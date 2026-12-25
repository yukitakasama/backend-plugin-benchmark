import './handlers.ts';
import { startWorker } from './queue.ts';

const worker = startWorker();
console.log(`queue worker started: ${worker.workerId}`);

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  const drainMs = Number(process.env.QUEUE_DRAIN_MS || 5000);
  try {
    await worker.stop({ drainMs: Number.isFinite(drainMs) ? drainMs : 5000 });
  } finally {
    process.exit(0);
  }
}

process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });