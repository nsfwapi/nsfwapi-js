import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { NsfwApiTimeoutError } from './errors.js';
import { createAbortError, HttpClient, sleep } from './http.js';
import type {
  Balance,
  CreateTaskOptions,
  CreateTaskParams,
  FileListResponse,
  FileUploadInput,
  GenerateTaskOptions,
  ListFilesQuery,
  ListTasksQuery,
  Model,
  ModelListResponse,
  NsfwApiOptions,
  RequestOptions,
  Task,
  TaskListResponse,
  UploadedFile,
  UploadFileOptions,
  UploadFromUrlOptions,
  WaitTaskOptions,
} from './types.js';

export const DEFAULT_BASE_URL = 'https://nsfwapi.io/api/v1';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_WAIT_TIMEOUT_MS = 300_000;

const TERMINAL_STATUSES = new Set(['success', 'fail']);

export class ModelsResource {
  constructor(private readonly http: HttpClient) {}

  /** List all available models, including their `input_schema` and `pricing`. */
  list(options?: RequestOptions): Promise<ModelListResponse> {
    return this.http.request<ModelListResponse>({
      method: 'GET',
      path: '/models',
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  /** Fetch one model by ID. */
  get(id: string, options?: RequestOptions): Promise<Model> {
    return this.http.request<Model>({
      method: 'GET',
      path: `/models/${encodeURIComponent(id)}`,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }
}

export class TasksResource {
  constructor(private readonly http: HttpClient) {}

  private createWithDeadline(
    params: CreateTaskParams,
    options: CreateTaskOptions | undefined,
    deadlineMs?: number,
  ): Promise<Task> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (options?.idempotencyKey) {
      headers['Idempotency-Key'] = options.idempotencyKey;
    }

    const payload: Record<string, unknown> = {
      model: params.model,
      input: params.input,
    };
    if (params.callback_url !== undefined) {
      payload.callback_url = params.callback_url;
    }

    return this.http.request<Task>({
      method: 'POST',
      path: '/tasks',
      headers,
      body: JSON.stringify(payload),
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
      deadlineMs,
      // Safe to retry only when the caller provided an Idempotency-Key
      retryable: Boolean(options?.idempotencyKey),
    });
  }

  /** Create an asynchronous image or video generation task. */
  create(params: CreateTaskParams, options?: CreateTaskOptions): Promise<Task> {
    return this.createWithDeadline(params, options);
  }

  private getWithDeadline(id: string, options: RequestOptions | undefined, deadlineMs?: number): Promise<Task> {
    return this.http.request<Task>({
      method: 'GET',
      path: `/tasks/${encodeURIComponent(id)}`,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
      deadlineMs,
    });
  }

  /** Fetch one task by ID. */
  get(id: string, options?: RequestOptions): Promise<Task> {
    return this.getWithDeadline(id, options);
  }

  /** List tasks (newest first, cursor paginated). */
  list(query?: ListTasksQuery, options?: RequestOptions): Promise<TaskListResponse> {
    return this.http.request<TaskListResponse>({
      method: 'GET',
      path: '/tasks',
      query: query
        ? {
            limit: query.limit,
            cursor: query.cursor,
            status: query.status,
            model: query.model,
          }
        : undefined,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  private async waitUntil(id: string, options: WaitTaskOptions | undefined, deadline: number, timeoutMs: number): Promise<Task> {
    const intervalMs = options?.intervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const signal = options?.signal;

    while (true) {
      if (signal?.aborted) throw signal.reason ?? createAbortError();
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new NsfwApiTimeoutError(`Task ${id} did not finish within ${timeoutMs} ms.`);
      }

      const task = await this.getWithDeadline(
        id,
        {
          signal,
          timeoutMs: Number.isFinite(remaining) ? Math.min(remaining, DEFAULT_TIMEOUT_MS) : undefined,
        },
        deadline,
      );
      options?.onPoll?.(task);

      if (TERMINAL_STATUSES.has(task.status)) {
        return task;
      }

      const nextRemaining = deadline - Date.now();
      if (nextRemaining <= 0) {
        throw new NsfwApiTimeoutError(`Task ${id} did not finish within ${timeoutMs} ms.`);
      }
      await sleep(Math.min(intervalMs, nextRemaining), signal);
    }
  }

  /** Poll a task until it reaches a terminal state (`success` or `fail`). */
  async wait(id: string, options?: WaitTaskOptions): Promise<Task> {
    const timeoutMs = options?.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
    return this.waitUntil(id, options, deadline, timeoutMs);
  }

  /** Create a task and poll until it finishes (`success` or `fail`) within a single total deadline. */
  async generate(params: CreateTaskParams, options?: GenerateTaskOptions): Promise<Task> {
    const timeoutMs = options?.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
    const remainingForCreate = deadline - Date.now();
    if (remainingForCreate <= 0) {
      throw new NsfwApiTimeoutError(`Task generation timed out after ${timeoutMs} ms.`);
    }

    const createTimeout =
      options?.requestTimeoutMs !== undefined && Number.isFinite(remainingForCreate)
        ? Math.min(options.requestTimeoutMs, remainingForCreate)
        : options?.requestTimeoutMs ?? (Number.isFinite(remainingForCreate) ? remainingForCreate : undefined);

    const created = await this.createWithDeadline(
      params,
      {
        idempotencyKey: options?.idempotencyKey,
        signal: options?.signal,
        timeoutMs: createTimeout,
      },
      deadline,
    );
    if (TERMINAL_STATUSES.has(created.status)) {
      return created;
    }
    return this.waitUntil(created.id, options, deadline, timeoutMs);
  }
}

export class FilesResource {
  constructor(private readonly http: HttpClient) {}

  /**
   * Upload a local file, Buffer, Uint8Array or Blob via `multipart/form-data`.
   * Uploaded files are retained for 24 hours and can be passed as task input URLs.
   */
  async upload(input: FileUploadInput, options?: UploadFileOptions): Promise<UploadedFile> {
    if ((options?.model !== undefined) !== (options?.field !== undefined)) {
      throw new Error('`model` and `field` must be provided together (or both omitted).');
    }

    let blob: Blob;
    let filename = options?.filename;

    if (typeof input === 'string') {
      const bytes = await readFile(input);
      filename = filename ?? basename(input);
      blob = new Blob([bytes], options?.contentType ? { type: options.contentType } : undefined);
    } else if (input instanceof Blob) {
      blob = input;
      if (!filename && 'name' in input && typeof (input as { name?: unknown }).name === 'string') {
        filename = (input as { name: string }).name;
      }
    } else {
      const copy = new Uint8Array(input.byteLength);
      copy.set(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
      blob = new Blob([copy], options?.contentType ? { type: options.contentType } : undefined);
    }

    const form = new FormData();
    // API contract requires `model` and `field` text parts before the `file` part.
    if (options?.model !== undefined) form.append('model', options.model);
    if (options?.field !== undefined) form.append('field', options.field);
    if (filename) {
      form.append('file', blob, filename);
    } else {
      form.append('file', blob);
    }

    return this.http.request<UploadedFile>({
      method: 'POST',
      path: '/files',
      body: form,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
      retryable: false,
    });
  }

  /** Import a file from a public `https://` URL and store it for 24 hours. */
  uploadFromUrl(url: string, options?: UploadFromUrlOptions): Promise<UploadedFile> {
    if ((options?.model !== undefined) !== (options?.field !== undefined)) {
      throw new Error('`model` and `field` must be provided together (or both omitted).');
    }

    const payload: Record<string, string> = { url };
    if (options?.name !== undefined) payload.name = options.name;
    if (options?.model !== undefined) payload.model = options.model;
    if (options?.field !== undefined) payload.field = options.field;

    return this.http.request<UploadedFile>({
      method: 'POST',
      path: '/files',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
      retryable: false,
    });
  }

  /** List uploaded files that have not expired or been deleted (newest first). */
  list(query?: ListFilesQuery, options?: RequestOptions): Promise<FileListResponse> {
    return this.http.request<FileListResponse>({
      method: 'GET',
      path: '/files',
      query: query
        ? {
            kind: query.kind,
            limit: query.limit,
            cursor: query.cursor,
          }
        : undefined,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  /** Fetch metadata for one uploaded file by ID. */
  get(id: string, options?: RequestOptions): Promise<UploadedFile> {
    return this.http.request<UploadedFile>({
      method: 'GET',
      path: `/files/${encodeURIComponent(id)}`,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  /** Delete an uploaded file immediately before its 24-hour expiry. */
  delete(id: string, options?: RequestOptions): Promise<void> {
    return this.http.request<void>({
      method: 'DELETE',
      path: `/files/${encodeURIComponent(id)}`,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
      retryable: false,
    });
  }
}

export class BalanceResource {
  constructor(private readonly http: HttpClient) {}

  /** Fetch the account USD balance and this API key's quota usage. */
  get(options?: RequestOptions): Promise<Balance> {
    return this.http.request<Balance>({
      method: 'GET',
      path: '/balance',
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }
}

/**
 * Official client for NSFW API (`https://nsfwapi.io/api/v1`).
 */
export class NsfwApi {
  readonly models: ModelsResource;
  readonly tasks: TasksResource;
  readonly files: FilesResource;
  readonly balance: BalanceResource;

  constructor(options: NsfwApiOptions = {}) {
    const apiKey = options.apiKey ?? process.env.NSFWAPI_KEY;
    if (!apiKey) {
      throw new Error(
        'Missing NSFW API key. Pass `apiKey` to `new NsfwApi({ apiKey })` or set the `NSFWAPI_KEY` environment variable.',
      );
    }

    const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new Error('Global `fetch` is unavailable. Use Node.js 18+ or pass a custom `fetch` implementation.');
    }

    const http = new HttpClient({
      apiKey,
      baseUrl,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxRetries: options.maxRetries ?? DEFAULT_MAX_RETRIES,
      fetchImpl,
    });

    this.models = new ModelsResource(http);
    this.tasks = new TasksResource(http);
    this.files = new FilesResource(http);
    this.balance = new BalanceResource(http);
  }
}
