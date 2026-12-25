import { registerHandler } from './queue.ts';

registerHandler('echo', async (job) => {
  return job.payload;
});