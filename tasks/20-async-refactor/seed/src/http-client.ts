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

// Baseline callback API: no timeout, no AbortSignal, and all HTTP statuses are
// delivered as successful results. Network failures arrive as callback errors.
export function fetchJson(
  url: string,
  cb: (err: Error | null, result?: JsonResponse) => void,
): void {
  const started = performance.now();
  fetch(url).then(
    async (res) => {
      const body = await res.text();
      logInfo('http.client', {
        method: 'GET',
        url,
        status: res.status,
        durationMs: performance.now() - started,
      });
      cb(null, {
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        body,
      });
    },
    (err: unknown) => {
      logInfo('http.client', {
        method: 'GET',
        url,
        status: 0,
        durationMs: performance.now() - started,
      });
      cb(err as Error);
    },
  );
}
