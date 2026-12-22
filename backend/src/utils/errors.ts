/**
 * Typed application error carrying an explicit HTTP status and stable machine code.
 * Prevents controllers from leaking internal errors, SQL details, or stack traces.
 */
export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, message: string, code: string) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
  }
}
