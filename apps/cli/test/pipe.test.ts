import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const MAIN = join(ROOT, 'apps', 'cli', 'src', 'main.ts');
let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'openhoop-pipe-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

interface Result {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function runWithClosedPipe(args: string[], close: 'stdout' | 'stderr' = 'stdout'): Promise<Result> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', MAIN, ...args], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    if (close === 'stdout') child.stdout.destroy();
    else child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    if (close === 'stderr') child.stderr.destroy();
    else child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => resolveRun({ code, signal, stdout, stderr }));
  });
}

describe('closed output pipes', () => {
  it.each([false, true])('quietly finishes simulated triage when stdout closes (JSON: %s)', async (json) => {
    const db = join(dir, `closed-stdout-${json}.db`);
    const out = join(dir, `closed-stdout-${json}.json`);
    const args = ['triage', '--sim=7', '--db', db, '--out', out, '--hr-seconds', '0', '--scan-seconds', '1'];
    if (json) args.push('--json');
    const run = await runWithClosedPipe(args);
    expect(run.stderr).not.toMatch(/EPIPE|Unhandled 'error' event/);
    expect(run.signal).toBeNull();
    expect(run.code).toBe(0);
    expect(existsSync(db)).toBe(true);
    expect(existsSync(out)).toBe(true);
  }, 60_000);

  it('keeps stdout working when stderr closes', async () => {
    const run = await runWithClosedPipe(['unknown-command', '--json'], 'stderr');
    expect(run.signal).toBeNull();
    expect(run.code).toBe(2);
    expect(JSON.parse(run.stdout)).toEqual({ error: 'unknown command "unknown-command". Run `help`.' });
  });

  it.skipIf(process.platform !== 'linux' || !existsSync('/dev/full'))('reports a non-EPIPE output failure', async () => {
    const fd = openSync('/dev/full', 'w');
    const run = await new Promise<Result>((resolveRun, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', MAIN, '--help'], {
        cwd: ROOT, stdio: ['ignore', fd, 'pipe'],
      });
      closeSync(fd);
      let stderr = '';
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code, signal) => resolveRun({ code, signal, stdout: '', stderr }));
    });
    expect(run.signal).toBeNull();
    expect(run.code).toBe(1);
    expect(run.stderr).not.toMatch(/Unhandled 'error' event/);
    expect(run.stderr).toMatch(/ENOSPC|no space left/i);
  });
});
