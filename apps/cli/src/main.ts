import { pathToFileURL } from 'node:url';
import { CliError, UsageError, parseCommandLine } from './args';
import type { Command } from './command';
import { compareCommand } from './commands/compare';
import { decode } from './commands/decode';
import { daysCommand } from './commands/days';
import { exportCommand } from './commands/export';
import { makeHelp, helpLines } from './commands/help';
import { live } from './commands/live';
import { profileCommand } from './commands/profile';
import { recompute } from './commands/recompute';
import { sim } from './commands/sim';
import { sync } from './commands/sync';
import { triage } from './commands/triage';
import { BLUETOOTH_NOTICE, createContext } from './context';
import type { Sink } from './context';
import { errorMessage } from './format';

const WORKING: readonly Command[] = [triage, live, sync, recompute, daysCommand, exportCommand, decode, sim, profileCommand, compareCommand];
const COMMANDS: readonly Command[] = [...WORKING, makeHelp(() => WORKING)];

function withDefaultSim(argv: readonly string[], command: Command): string[] {
  const hasSim = argv.some((arg) => arg === '--sim' || arg.startsWith('--sim='));
  return command.alwaysSimulated === true && !hasSim ? [...argv, '--sim=1'] : [...argv];
}

function usageFor(command: Command): string[] {
  return [command.summary, ...command.usage.map((u) => `  ${u}`), '', 'Run `help` for the options every command accepts.'];
}

export async function main(argv: readonly string[], sink: Sink): Promise<number> {
  const wantsJson = argv.includes('--json');
  const fail = (message: string, code: number): number => {
    sink.stderr(`error: ${message}\n`);
    if (wantsJson) sink.stdout(`${JSON.stringify({ error: message }, null, 2)}\n`);
    return code;
  };

  const [name] = argv;
  if (name === undefined || name.startsWith('-')) {
    if (name === undefined || name === '--help' || name === '-h') {
      for (const line of helpLines(WORKING)) sink.stdout(`${line}\n`);
      return name === undefined ? 2 : 0;
    }
    return fail(`expected a command first, got "${name}". Run \`help\`.`, 2);
  }
  const command = COMMANDS.find((c) => c.name === name);
  if (command === undefined) return fail(`unknown command "${name}". Run \`help\`.`, 2);

  let context: ReturnType<typeof createContext> | null = null;
  try {
    const args = parseCommandLine(withDefaultSim(argv, command), command.options);
    if (args.flag('help') && command.name !== 'help') {
      for (const line of usageFor(command)) sink.stdout(`${line}\n`);
      return 0;
    }
    context = createContext(args, sink);
    if (command.bluetooth && context.sim === null) context.log(BLUETOOTH_NOTICE);
    const result = await command.run(context);
    if (context.json) sink.stdout(`${JSON.stringify(result.json, null, 2)}\n`);
    return result.exitCode ?? 0;
  } catch (error) {
    if (error instanceof UsageError) return fail(error.message, 2);
    if (error instanceof CliError) return fail(error.message, error.exitCode);
    return fail(errorMessage(error), 1);
  } finally {
    await context?.close().catch(() => undefined);
  }
}

// A downstream reader may close its pipe while main is still running. Do not
// exit from the stream error handler: main's finally block owns the cleanup.
function processWriter(stream: NodeJS.WriteStream) {
  let closed = false;
  let failure: Error | undefined;
  const record = (error?: Error | null): void => {
    if (error === undefined || error === null) return;
    closed = true;
    if ((error as NodeJS.ErrnoException).code !== 'EPIPE') failure ??= error;
  };
  stream.on('error', record);

  const write = (text: string): void => {
    if (closed || stream.destroyed) return;
    stream.write(text, record);
  };
  const flush = (): Promise<void> => new Promise((resolve) => {
    if (closed || stream.destroyed) {
      resolve();
      return;
    }
    stream.write('', (error) => {
      record(error);
      resolve();
    });
  });
  return { write, flush, failure: () => failure, available: () => !closed && !stream.destroyed };
}

async function runFromProcess(): Promise<void> {
  const stdout = processWriter(process.stdout);
  const stderr = processWriter(process.stderr);
  const code = await main(process.argv.slice(2), { stdout: stdout.write, stderr: stderr.write });
  await stdout.flush();
  await stderr.flush();

  const failures = [stdout.failure(), stderr.failure()].filter((error): error is Error => error !== undefined);
  for (const error of failures) {
    const diagnostic = stderr.available() ? stderr : stdout;
    diagnostic.write(`error: ${errorMessage(error)}\n`);
    await diagnostic.flush();
  }
  process.exit(failures.length > 0 && code === 0 ? 1 : code);
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) void runFromProcess();
