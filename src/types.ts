export type TaskStatus = 'waiting' | 'queuing' | 'generating' | 'success' | 'fail';

export type TaskErrorCode = 'upstream_rejected' | 'upstream_failed' | 'timeout' | 'internal_error' | (string & {});

export type ModelType = 'image' | 'video';

export type FileKind = 'image' | 'video' | 'audio' | 'document';

export type FileFormat =
  | 'jpeg'
  | 'png'
  | 'webp'
  | 'bmp'
  | 'gif'
  | 'mp4'
  | 'mov'
  | 'wav'
  | 'mp3'
  | 'pdf'
  | 'docx'
  | 'pptx'
  | 'xlsx'
  | 'txt'
  | 'md'
  | (string & {});

export interface ErrorDetail {
  field?: string;
  message: string;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: ErrorDetail[];
  };
}

export interface LayerBoundingBox {
  absolute?: number[];
  normalized?: number[];
}

export interface TaskOutputLayer {
  url: string;
  z_index: number;
  name?: string;
  description?: string;
  size?: string;
  bounding_box?: LayerBoundingBox;
  text_recognition?: Record<string, unknown>;
}

export interface TaskOutput {
  urls: string[];
  expires_at: string | null;
  duration_seconds?: number;
  seed?: number;
  last_frame_url?: string;
  layers?: TaskOutputLayer[];
}

export interface TaskErrorInfo {
  code: TaskErrorCode;
  message: string;
}

export interface Task {
  id: string;
  model: string;
  status: TaskStatus;
  input: Record<string, unknown>;
  output: TaskOutput | null;
  error: TaskErrorInfo | null;
  cost: string;
  refunded: boolean;
  created_at: string;
  completed_at: string | null;
}

export interface CreateTaskParams {
  model: string;
  input: Record<string, unknown>;
  callback_url?: string;
}

export interface ListTasksQuery {
  limit?: number;
  cursor?: string;
  status?: TaskStatus;
  model?: string;
}

export interface TaskListResponse {
  data: Task[];
  next_cursor: string | null;
}

export interface PricingRule {
  type: 'per_task' | 'per_image' | 'per_second' | (string & {});
  price: string;
  quantity_field?: string;
  by?: {
    field: string;
    prices: Record<string, string>;
  };
  per_item?: {
    field: string;
    price: string;
    free?: number;
  };
  auto?: {
    value: number;
    max: number;
  };
  alt?: {
    field: string;
    price?: string;
    prices?: Record<string, string>;
    add_quantity?: number;
    /** When true, only reference input seconds use these rates. */
    input_only?: boolean;
  };
}

export interface Model {
  id: string;
  type: ModelType;
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  pricing: PricingRule;
}

export interface ModelListResponse {
  data: Model[];
}

export interface UploadedFile {
  id: string;
  url: string;
  name: string;
  kind: FileKind;
  format: FileFormat;
  mime: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  has_alpha: boolean | null;
  created_at: string;
  expires_at: string;
}

export interface ListFilesQuery {
  kind?: FileKind;
  limit?: number;
  cursor?: string;
}

export interface FileListResponse {
  data: UploadedFile[];
  next_cursor: string | null;
}

export interface BalanceKeyInfo {
  quota: string | null;
  used: string;
}

export interface Balance {
  balance: string;
  currency: 'USD' | (string & {});
  key: BalanceKeyInfo;
}

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface CreateTaskOptions extends RequestOptions {
  idempotencyKey?: string;
}

export interface WaitTaskOptions {
  /** Poll interval in milliseconds. Defaults to 2000. */
  intervalMs?: number;
  /** Maximum total wait time in milliseconds. Defaults to 300000 (5 minutes). */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Invoked after each poll response. */
  onPoll?: (task: Task) => void;
}

export interface GenerateTaskOptions extends CreateTaskOptions, WaitTaskOptions {
  /** Optional per-request HTTP timeout in milliseconds (separate from total wait timeoutMs). */
  requestTimeoutMs?: number;
}

export type FileUploadInput = string | Buffer | Uint8Array | Blob;

export interface UploadFileOptions extends RequestOptions {
  filename?: string;
  contentType?: string;
  model?: string;
  field?: string;
}

export interface UploadFromUrlOptions extends RequestOptions {
  name?: string;
  model?: string;
  field?: string;
}

export interface NsfwApiOptions {
  /** API key (`sk-...`). Defaults to `process.env.NSFWAPI_KEY`. */
  apiKey?: string;
  /** Base API URL. Defaults to `https://nsfwapi.io/api/v1`. */
  baseUrl?: string;
  /** Default per-request timeout in milliseconds. Defaults to 30000. */
  timeoutMs?: number;
  /** Maximum retries on transient errors (429/5xx/network). Defaults to 2. */
  maxRetries?: number;
  /** Custom fetch implementation (useful for tests or edge runtimes). */
  fetch?: typeof globalThis.fetch;
}

export type WebhookHeaders = Headers | Record<string, string | string[] | undefined>;

export interface VerifyWebhookSignatureParams {
  rawBody: string | Buffer | Uint8Array;
  headers: WebhookHeaders;
  secret: string;
  /** Allowed clock skew / replay window in seconds. Defaults to 300 (5 minutes). Set 0 to disable timestamp check. */
  toleranceSec?: number;
  /** Override current Unix time in seconds (for deterministic tests). */
  nowSec?: number;
}

export interface WebhookTaskEvent {
  event: 'task.succeeded' | 'task.failed';
  data: Task;
}

export interface WebhookTestEvent {
  event: 'test';
  data: { test: true; [key: string]: unknown };
}

export type WebhookEvent = WebhookTaskEvent | WebhookTestEvent;
