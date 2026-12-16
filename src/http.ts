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

export class HttpClient {
  constructor(private readonly config: HttpClientConfig) {}

  async request<T>(req: HttpRequest): Promise<T> {
    const url = buildUrl(this.config.baseUrl, req.path, req.query);
    const timeoutMs = req.timeoutMs ?? this.config.timeoutMs;
    const canRetry = req.retryable ?? req.method === 'GET';
    const maxAttempts = canRetry ? this.config.maxRetries + 1 : 1;

    let attempt = 0;
    while (true) {
      attempt += 1;
      const controller = new AbortController();
      let timedOut = false;

      const onOuterAbort = () => controller.abort(req.signal?.reason ?? createAbortError());
      if (req.signal) {
        if (req.signal.aborted) throw req.signal.reason ?? createAbortError();
        req.signal.addEventListener('abort', onOuterAbort, { once: true });
      }

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              controller.abort();
            }, timeoutMs)
          : undefined;

      try {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${this.config.apiKey}`,
          Accept: 'application/json',
          ...req.headers,
        };

        const response = await this.config.fetchImpl(url, {
          method: req.method,
          headers,
          body: req.body,
          signal: controller.signal,
        });

        const requestId =
          response.headers.get('x-request-id') ??
          response.headers.get('cf-ray') ??
          undefined;
        const retryAfterSeconds = parseRetryAfter(response.headers.get('retry-after'));

        if (!response.ok) {
          const text = await response.text();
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
            await sleep(delayMs, req.signal);
            continue;
          }
          throw error;
        }

        if (response.status === 204) {
          return undefined as T;
        }

        return (await response.json()) as T;
      } catch (err) {
        if (err instanceof NsfwApiError) throw err;
        if (req.signal?.aborted) throw req.signal.reason ?? createAbortError();

        if (timedOut) {
          const timeoutErr = new NsfwApiTimeoutError(`Request timed out after ${timeoutMs} ms.`, err);
          if (attempt < maxAttempts) {
            await sleep(Math.min(500 * 2 ** (attempt - 1), 10_000), req.signal);
            continue;
          }
          throw timeoutErr;
        }

        const networkErr = new NsfwApiError({
          status: 0,
          code: 'network_error',
          message: err instanceof Error ? err.message : 'Network request failed.',
          cause: err,
        });
        if (attempt < maxAttempts) {
          await sleep(Math.min(500 * 2 ** (attempt - 1), 10_000), req.signal);
          continue;
        }
        throw networkErr;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (req.signal) req.signal.removeEventListener('abort', onOuterAbort);
      }
    }
  }
}
