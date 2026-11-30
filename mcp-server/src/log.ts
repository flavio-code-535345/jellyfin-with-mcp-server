// Minimal structured logger. Everything goes to stderr so stdout stays free for the stdio transport.

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
let threshold = ORDER.info;

export function setLogLevel(level: string | undefined): void {
  const key = (level ?? 'info').toLowerCase();
  if (key in ORDER) threshold = ORDER[key as LogLevel];
}

function write(level: LogLevel, message: string, fields?: Record<string, unknown>): void {
  if (ORDER[level] < threshold) return;
  let line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${message}`;
  if (fields && Object.keys(fields).length > 0) line += ` ${JSON.stringify(fields)}`;
  process.stderr.write(`${line}\n`);
}

export const log = {
  debug: (message: string, fields?: Record<string, unknown>): void => write('debug', message, fields),
  info: (message: string, fields?: Record<string, unknown>): void => write('info', message, fields),
  warn: (message: string, fields?: Record<string, unknown>): void => write('warn', message, fields),
  error: (message: string, fields?: Record<string, unknown>): void => write('error', message, fields),
};

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
