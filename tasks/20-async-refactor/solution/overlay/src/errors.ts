export type ErrorKind = 'validation' | 'notFound' | 'conflict' | 'upstream' | 'unexpected';

export const KIND_STATUS: Record<ErrorKind, number> = {
  validation: 400,
  notFound: 404,
  conflict: 409,
  upstream: 502,
  unexpected: 500,
};

export interface AppErrorOptions {
  kind?: ErrorKind;
  cause?: unknown;
}

function inferKind(code: string, status: number): ErrorKind {
  if (code === 'VALIDATION_ERROR' || status === 400) return 'validation';
  if (code === 'ORDER_NOT_FOUND' || code === 'NOT_FOUND' || status === 404) return 'notFound';
  if (
    code === 'ORDER_ALREADY_PAID' ||
    code === 'ORDER_NOT_PAYABLE' ||
    status === 409
  ) {
    return 'conflict';
  }
  if (code === 'UPSTREAM_ERROR' || status === 502 || status === 503 || status === 504) {
    return 'upstream';
  }
  return 'unexpected';
}

export class AppError extends Error {
  readonly kind: ErrorKind;
  readonly code: string;
  readonly status: number;
  readonly details?: Array<{ field: string; reason: string }>;

  constructor(
    message: string,
    code: string,
    status = 500,
    details?: Array<{ field: string; reason: string }>,
    options: AppErrorOptions = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.details = details;
    this.kind = options.kind ?? inferKind(code, status);
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

export function createAbortError(message = 'Operation aborted'): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

export function classifyError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof Error) {
    if (error.name === 'AbortError') {
      return new AppError('Operation aborted', 'ABORTED', 499, undefined, {
        kind: 'unexpected',
        cause: error,
      });
    }
    return new AppError(error.message || 'Internal server error', 'INTERNAL_ERROR', 500, undefined, {
      kind: 'unexpected',
      cause: error,
    });
  }
  return new AppError(
    typeof error === 'string' && error ? error : 'Internal server error',
    'INTERNAL_ERROR',
    500,
    undefined,
    { kind: 'unexpected' },
  );
}

export function statusForKind(kind: ErrorKind): number {
  return KIND_STATUS[kind];
}
