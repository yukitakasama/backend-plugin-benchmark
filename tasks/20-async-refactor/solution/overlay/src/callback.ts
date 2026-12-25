export function normalizeThrown(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error(typeof error === 'string' ? error : String(error));
}

// Bridges a Promise implementation to an error-first callback without turning
// a user callback exception into an unhandled rejection. The callback is
// scheduled outside the Promise chain and is invoked at most once because a
// Promise settles only once.
export function deliverCallback<T>(
  cb: (err: Error | null, value?: T) => void,
  promise: Promise<T | undefined>,
): void {
  promise
    .then(
      (value) => {
        queueMicrotask(() => cb(null, value));
      },
      (error: unknown) => {
        queueMicrotask(() => cb(normalizeThrown(error)));
      },
    )
    .catch(() => {
      // Handlers above never throw before scheduling the microtask.
    });
}
