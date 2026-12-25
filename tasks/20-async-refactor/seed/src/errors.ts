export class AppError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Array<{ field: string; reason: string }>;

  constructor(
    message: string,
    code: string,
    status = 500,
    details?: Array<{ field: string; reason: string }>,
  ) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}
