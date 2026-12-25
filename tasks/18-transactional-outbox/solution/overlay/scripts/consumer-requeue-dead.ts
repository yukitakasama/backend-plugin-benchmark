import fsp from 'node:fs/promises';
import path from 'node:path';

const queueDir = process.env.QUEUE_DIR || path.join(process.cwd(), 'var', 'queue');
const deadDir = path.join(queueDir, 'dead');

async function main(): Promise<void> {
  let names: string[] = [];
  try {
    const entries = await fsp.readdir(deadDir, { withFileTypes: true });
    names = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json') && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  await fsp.mkdir(queueDir, { recursive: true });
  let requeued = 0;
  for (const name of names) {
    const source = path.join(deadDir, name);
    let content: string;
    try {
      content = await fsp.readFile(source, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    let output = content;
    try {
      const parsed: unknown = JSON.parse(content);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const message = parsed as Record<string, unknown>;
        delete message.lastError;
        delete message.deadAt;
        delete message.attempts;
        output = JSON.stringify(message);
      }
    } catch { /* keep raw content when it is not valid JSON */ }
    const tmpPath = path.join(queueDir, `.tmp-requeue-${name}-${process.pid}.json`);
    await fsp.writeFile(tmpPath, output, 'utf8');
    await fsp.rename(tmpPath, path.join(queueDir, name));
    await fsp.rm(source, { force: true });
    requeued += 1;
  }
  console.log(JSON.stringify({ requeued }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
