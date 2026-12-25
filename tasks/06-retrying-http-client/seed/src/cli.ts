import { requestWithRetry } from './http-client.ts';

const url = process.argv[2];
if (!url) {
  console.error('usage: node src/cli.ts <url>');
  process.exit(2);
}

try {
  const res = await requestWithRetry(url);
  console.log(JSON.stringify({ status: res.status }));
  console.log(res.body);
} catch (err) {
  const e = err as { kind?: string; status?: number; message?: string };
  console.error(JSON.stringify({ kind: e.kind, status: e.status, message: e.message }));
  process.exit(1);
}
