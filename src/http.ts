import { NsfwApiError, NsfwApiTimeoutError } from './errors.js';
import type { ApiErrorBody, ErrorDetail } from './types.js';

export interface HttpClientConfig {
  apiKey: string;
  baseUrl: string;
  timeoutMs: number;
  maxRetries: number;
  fetchImpl: typeof globalThis.fetch;
}

export interface HttpRequest {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  query?: Record<string, string | number | undefined>;
  headers?: Record<string, string>;
  body?: BodyInit;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Optional absolute epoch ms deadline; takes precedence over timeoutMs when tighter. */
  deadlineMs?: number;
  retryable?: boolean;
}

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? createAbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? createAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createAbortError(): Error {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const diffSec = Math.ceil((dateMs - Date.now()) / 1000);
    return diffSec > 0 ? diffSec : 0;
  }
  return undefined;
}

function buildUrl(baseUrl: string, path: string, query?: Record<string, string | number | undefined>): string {
  const url = new URL(`${baseUrl}${path}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return url.toString();
}

function parseErrorBody(text: string): { code?: string; message?: string; details?: ErrorDetail[] } {
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as Partial<ApiErrorBody>;
    if (parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error === 'object') {
      return {
        code: typeof parsed.error.code === 'string' ? parsed.error.code : undefined,
        message: typeof parsed.error.message === 'string' ? parsed.error.message : undefined,
        details: Array.isArray(parsed.error.details) ? parsed.error.details : undefined,
      };
    }
  } catch {
    // Non-JSON error body
  }
  return {};
}

function raceWithDeadline<T>(
  promise: Promise<T>,
  remainingMs: number,
  timeoutMessage: string,
  onTimeout: () => void,
  signal?: AbortSignal,
): Promise<T> {
  if (!Number.isFinite(remainingMs) && !signal) {
    return promise;
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      onTimeout();
      reject(signal?.reason ?? createAbortError());
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (Number.isFinite(remainingMs)) {
      if (remainingMs <= 0) {
        settled = true;
        cleanup();
        onTimeout();
        reject(new NsfwApiTimeoutError(timeoutMessage));
        return;
      }
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        onTimeout();
        reject(new NsfwApiTimeoutError(timeoutMessage));
      }, remainingMs);
    }

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

export class HttpClient {
  constructor(private readonly config: HttpClientConfig) {}

  async request<T>(req: HttpRequest): Promise<T> {
    const url = buildUrl(this.config.baseUrl, req.path, req.query);
    const timeoutMs = req.timeoutMs ?? this.config.timeoutMs;
    const ownDeadline = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
    const deadline =
      req.deadlineMs !== undefined ? Math.min(ownDeadline, req.deadlineMs) : ownDeadline;
    const timeoutLabel = Number.isFinite(deadline)
      ? `Request timed out after ${timeoutMs} ms.`
      : 'Request timed out.';

    const canRetry = req.retryable ?? req.method === 'GET';
    const maxAttempts = canRetry ? this.config.maxRetries + 1 : 1;

    let attempt = 0;
    while (true) {
      attempt += 1;
      if (req.signal?.aborted) throw req.signal.reason ?? createAbortError();

      const remainingBefore = deadline - Date.now();
      if (remainingBefore <= 0) {
        throw new NsfwApiTimeoutError(timeoutLabel);
      }

      const controller = new AbortController();
      const onOuterAbort = () => controller.abort(req.signal?.reason ?? createAbortError());
      if (req.signal) {
        req.signal.addEventListener('abort', onOuterAbort, { once: true });
      }

      try {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${this.config.apiKey}`,
          Accept: 'application/json',
          ...req.headers,
        };

        const fetchPromise = this.config.fetchImpl(url, {
          method: req.method,
          headers,
          body: req.body,
          signal: controller.signal,
        });

        const response = await raceWithDeadline(
          fetchPromise,
          remainingBefore,
          timeoutLabel,
          () => controller.abort(),
          req.signal,
        );

        const requestId =
          response.headers.get('x-request-id') ??
          response.headers.get('cf-ray') ??
          undefined;
        const retryAfterSeconds = parseRetryAfter(response.headers.get('retry-after'));

        if (!response.ok) {
          const remainingForBody = deadline - Date.now();
          const text = await raceWithDeadline(
            response.text(),
            remainingForBody,
            timeoutLabel,
            () => controller.abort(),
            req.signal,
          );
          const parsed = parseErrorBody(text);
          const error = new NsfwApiError({
            status: response.status,
            code: parsed.code ?? `http_${response.status}`,
            message: parsed.message ?? (text || `Request failed with status ${response.status}.`),
            details: parsed.details,
            requestId,
            retryAfterSeconds,
          });

          if (attempt < maxAttempts && RETRYABLE_STATUSES.has(response.status)) {
            const delayMs =
              retryAfterSeconds !== undefined
                ? retryAfterSeconds * 1000
                : Math.min(500 * 2 ** (attempt - 1), 10_000);
            const remainingForRetry = deadline - Date.now();
            if (remainingForRetry <= 0 || delayMs >= remainingForRetry) {
              throw new NsfwApiTimeoutError(timeoutLabel, error);
            }
            await sleep(delayMs, req.signal);
            continue;
          }
          throw error;
        }

        if (response.status === 204) {
          return undefined as T;
        }

        const remainingForJson = deadline - Date.now();
        return await raceWithDeadline(
          response.json() as Promise<T>,
          remainingForJson,
          timeoutLabel,
          () => controller.abort(),
          req.signal,
        );
      } catch (err) {
        if (err instanceof NsfwApiTimeoutError) throw err;
        if (err instanceof NsfwApiError) throw err;
        if (req.signal?.aborted) throw req.signal.reason ?? createAbortError();

        const remainingAfterErr = deadline - Date.now();
        if (remainingAfterErr <= 0) {
          throw new NsfwApiTimeoutError(timeoutLabel, err);
        }

        const networkErr = new NsfwApiError({
          status: 0,
          code: 'network_error',
          message: err instanceof Error ? err.message : 'Network request failed.',
          cause: err,
        });
        if (attempt < maxAttempts) {
          const delayMs = Math.min(500 * 2 ** (attempt - 1), 10_000);
          if (delayMs >= remainingAfterErr) {
            throw new NsfwApiTimeoutError(timeoutLabel, networkErr);
          }
          await sleep(delayMs, req.signal);
          continue;
        }
        throw networkErr;
      } finally {
        if (req.signal) req.signal.removeEventListener('abort', onOuterAbort);
      }
    }
  }
}
