import { randomBytes } from 'node:crypto';
import { getContext, logInfo } from './logger.ts';
import { incCounter, observeHistogram } from './metrics.ts';

export type UpstreamResult = { status: number; body: string };

export async function fetchUpstream(url: string): Promise<UpstreamResult> {
  const ctx = getContext();
  const headers: Record<string, string> = {};
  if (ctx) {
    const childSpanId = randomBytes(8).toString('hex');
    headers.traceparent = `00-${ctx.traceId}-${childSpanId}-00`;
  }
  const started = performance.now();
  const res = await fetch(url, { headers });
  const body = await res.text();
  const duration = (performance.now() - started) / 1000;
  const host = new URL(url).host;
  logInfo('http.client', {
    method: 'GET',
    host,
    status: res.status,
    durationMs: duration * 1000,
  });
  const labels = { method: 'GET', host, status: String(res.status) };
  incCounter('http_client_requests_total', labels);
  observeHistogram('http_client_request_duration_seconds', labels, duration);
  return { status: res.status, body };
}
