export interface RequestWithRetryOptions {
  timeoutMs?: number;
  maxAttempts?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface RetryResponse {
  status: number;
  headers: Headers;
  body: string;
}

/**
 * Baseline implementation: a single fetch with no timeout, no retry and no
 * status handling. Replace it with the behaviour described in the task.
 */
export async function requestWithRetry(
  url: string | URL,
  options: RequestWithRetryOptions = {},
): Promise<RetryResponse> {
  const { fetchImpl = fetch, signal } = options;
  const init: RequestInit = {};
  if (signal) init.signal = signal;
  const res = await fetchImpl(url, init);
  return { status: res.status, headers: res.headers, body: await res.text() };
}
