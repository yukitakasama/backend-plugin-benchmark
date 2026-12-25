export function writeLog(entry: Record<string, unknown>): void {
  try {
    const line = JSON.stringify(entry);
    if (typeof line === 'string') process.stdout.write(`${line}\n`);
  } catch {
    /* logging must never fail the request or crash the process */
  }
}

// Stream write errors (EPIPE, ENOSPC, ...) are emitted asynchronously; swallow them.
process.stdout.on('error', () => {
  /* ignore log sink failures */
});