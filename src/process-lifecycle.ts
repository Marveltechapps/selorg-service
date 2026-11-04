import fs from 'fs';
import path from 'path';

export function fatalLogPath(): string {
  return path.join(process.cwd(), 'logs', 'fatal.log');
}

/** Synchronous so the line survives process.exit. Winston file transports can be skipped on crash. */
export function recordProcessEvent(kind: string, err: unknown, filePath = fatalLogPath()): void {
  const error = err instanceof Error ? err : new Error(err == null ? kind : String(err));
  const line =
    JSON.stringify({
      ts: new Date().toISOString(),
      kind,
      pid: process.pid,
      name: error.name,
      message: error.message,
      stack: error.stack,
    }) + '\n';
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, line);
  } catch {
    process.stderr.write(line);
  }
}

/** The HTTP listener must not open until the required database connection is up. */
export function canAcceptRequests(databaseConnected: boolean): boolean {
  return databaseConnected === true;
}

let draining = false;

/** LB readiness fails first so new traffic stops before sockets close. */
export function beginReadinessDrain(): void {
  draining = true;
}

export function isReadinessDraining(): boolean {
  return draining;
}

export function resetReadinessDrainForTests(): void {
  draining = false;
}
