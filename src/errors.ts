import type { ErrorDetail } from './types.js';

export interface NsfwApiErrorOptions {
  status: number;
  code: string;
  message: string;
  details?: ErrorDetail[];
  requestId?: string;
  retryAfterSeconds?: number;
  cause?: unknown;
}

/**
 * Structured error thrown by the NSFW API SDK for HTTP, network and timeout failures.
 */
export class NsfwApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: ErrorDetail[];
  readonly requestId?: string;
  readonly retryAfterSeconds?: number;

  constructor(options: NsfwApiErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'NsfwApiError';
    this.status = options.status;
    this.code = options.code;
    this.details = options.details;
    this.requestId = options.requestId;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

/**
 * Thrown when an HTTP request or `tasks.wait()` / `tasks.generate()` exceeds its timeout.
 */
export class NsfwApiTimeoutError extends NsfwApiError {
  constructor(message: string, cause?: unknown) {
    super({
      status: 0,
      code: 'timeout',
      message,
      cause,
    });
    this.name = 'NsfwApiTimeoutError';
  }
}
