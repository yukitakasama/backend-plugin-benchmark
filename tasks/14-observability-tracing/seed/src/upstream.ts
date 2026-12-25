import { logInfo } from './logger.ts';

export type UpstreamResult = { status: number; body: string };

export async function fetchUpstream(url: string): Promise<UpstreamResult> {
  const started = performance.now();
  const res = await fetch(url);
  const body = await res.text();
  const host = new URL(url).host;
  logInfo('http.client', {
    method: 'GET',
    host,
    status: res.status,
    durationMs: performance.now() - started,
  });
  return { status: res.status, body };
}
