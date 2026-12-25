import { deliverCallback } from './callback.ts';
import { getConfig } from './config.ts';
import { AppError, createAbortError, statusForKind } from './errors.ts';
import { logInfo } from './logger.ts';

export interface JsonResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface FetchJsonOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export async function fetchJsonAsync(
  url: string,
  options: FetchJsonOptions = {},
): Promise<JsonResponse> {
  const method = (options.method || 'GET').toUpperCase();
  const timeoutMs = options.timeoutMs ?? getConfig().upstreamTimeoutMs;
  const signals: AbortSignal[] = [];
  if (options.signal) signals.push(options.signal);
  if (timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs));
  const signal =
    signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);

  const init: RequestInit = { method };
  if (options.headers) init.headers = options.headers;
  if (options.body !== undefined) init.body = options.body;
  if (signal) init.signal = signal;

  const started = performance.now();
  let res: Response;
  let body: string;
  try {
    res = await fetch(url, init);
    body = await res.text();
  } catch (err) {
    logInfo('http.client', {
      method,
      url: String(url),
      status: 0,
      durationMs: performance.now() - started,
      aborted: Boolean(options.signal?.aborted),
    });
    if (options.signal?.aborted) {
      throw createAbortError();
    }
    throw new AppError(
      `Upstream request failed: ${err instanceof Error ? err.message : String(err)}`,
      'UPSTREAM_ERROR',
      statusForKind('upstream'),
      undefined,
      { kind: 'upstream', cause: err },
    );
  }

  logInfo('http.client', {
    method,
    url: String(url),
    status: res.status,
    durationMs: performance.now() - started,
  });

  if (res.status < 200 || res.status >= 300) {
    throw new AppError(
      `Upstream responded with status ${res.status}`,
      'UPSTREAM_ERROR',
      statusForKind('upstream'),
      undefined,
      { kind: 'upstream' },
    );
  }

  return {
    status: res.status,
    headers: Object.fromEntries(res.headers.entries()),
    body,
  };
}

export function fetchJson(
  url: string,
  cb: (err: Error | null, result?: JsonResponse) => void,
  options: FetchJsonOptions = {},
): void {
  deliverCallback(cb, fetchJsonAsync(url, options));
}
