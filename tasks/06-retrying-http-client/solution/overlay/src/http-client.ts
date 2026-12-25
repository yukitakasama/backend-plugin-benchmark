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

export type RetryErrorKind = 'timeout' | 'network' | 'http' | 'aborted';

export class RequestRetryError extends Error {
  readonly kind: RetryErrorKind;
  readonly status?: number;

  constructor(kind: RetryErrorKind, message: string, status?: number) {
    super(message);
    this.name = 'RequestRetryError';
    this.kind = kind;
    if (status !== undefined) this.status = status;
  }
}

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BACKOFF_BASE_MS = 200;
const DEFAULT_BACKOFF_MAX_MS = 1000;

function fail(kind: RetryErrorKind, message: string, status?: number): RequestRetryError {
  return new RequestRetryError(kind, message, status);
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function waitForBackoff(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(fail('aborted', 'Request aborted'));
      return;
    }
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(fail('aborted', 'Request aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      timer = undefined;
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
  });
}

async function attemptOnce(
  url: string | URL,
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<RetryResponse> {
  if (callerSignal?.aborted) throw fail('aborted', 'Request aborted');
  const controller = new AbortController();
  const combined = callerSignal
    ? AbortSignal.any([callerSignal, controller.signal])
    : controller.signal;
  let timedOut = false;

  return await new Promise<RetryResponse>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      combined.removeEventListener('abort', onAbort);
    };

    const settle = (handler: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      handler();
    };

    const onAbort = (): void => {
      if (callerSignal?.aborted) {
        settle(() => reject(fail('aborted', 'Request aborted')));
      } else {
        settle(() => reject(fail('timeout', `Request timed out after ${timeoutMs}ms`)));
      }
    };

    if (callerSignal?.aborted) {
      settle(() => reject(fail('aborted', 'Request aborted')));
      return;
    }

    combined.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      if (!settled) onAbort();
    }, Math.max(0, timeoutMs));

    Promise.resolve()
      .then(() => fetchImpl(url, { signal: combined }))
      .then(async (res) => {
        const body = await res.text();
        const value: RetryResponse = { status: res.status, headers: res.headers, body };
        settle(() => resolve(value));
      })
      .catch((err: unknown) => {
        if (callerSignal?.aborted) {
          settle(() => reject(fail('aborted', 'Request aborted')));
          return;
        }
        if (timedOut) {
          settle(() => reject(fail('timeout', `Request timed out after ${timeoutMs}ms`)));
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        settle(() => reject(fail('network', `Network error: ${message}`)));
      });
  });
}

export async function requestWithRetry(
  url: string | URL,
  options: RequestWithRetryOptions = {},
): Promise<RetryResponse> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
  const backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
  const backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
  const signal = options.signal;
  const fetchImpl = options.fetchImpl ?? fetch;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) throw fail('aborted', 'Request aborted');

    let failure: RequestRetryError;
    try {
      const response = await attemptOnce(url, timeoutMs, signal, fetchImpl);
      if (response.status >= 200 && response.status < 300) return response;
      failure = fail('http', `HTTP ${response.status}`, response.status);
      if (!isRetryableStatus(response.status)) throw failure;
    } catch (err) {
      if (err instanceof RequestRetryError) {
        if (err.kind === 'aborted') throw err;
        if (err.kind === 'http' && !isRetryableStatus(err.status ?? 0)) throw err;
        failure = err;
      } else {
        const message = err instanceof Error ? err.message : String(err);
        failure = fail('network', `Network error: ${message}`);
      }
    }

    if (attempt >= maxAttempts) throw failure;
    const cap = Math.min(backoffBaseMs * 2 ** (attempt - 1), backoffMaxMs);
    const delay = Math.max(0, Math.random() * cap);
    await waitForBackoff(delay, signal);
  }

  throw fail('network', 'Request failed');
}
