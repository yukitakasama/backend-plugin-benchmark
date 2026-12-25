import fs from 'node:fs';

const file = process.env.BENCH_UNHANDLED_LOG;
if (file) {
  const record = (type, value) => {
    try {
      const message = value && typeof value === 'object' && 'message' in value
        ? String(value.message)
        : String(value);
      const stack = value && typeof value === 'object' && 'stack' in value ? String(value.stack) : '';
      fs.appendFileSync(file, JSON.stringify({ type, message, stack }) + '\n');
    } catch {
      // best effort only
    }
  };
  process.on('unhandledRejection', (reason) => record('unhandledRejection', reason));
  process.on('uncaughtException', (err) => record('uncaughtException', err));
}
