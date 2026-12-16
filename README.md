# nsfwapi

Official Node.js and TypeScript SDK for [NSFW API](https://nsfwapi.io) — asynchronous AI image and video generation with pay-as-you-go USD billing, 24-hour input file hosting, and signed webhooks.

- Zero runtime dependencies (uses Node.js 18+ built-in `fetch`, `FormData`, and `node:crypto`)
- Dual ESM + CommonJS build with full TypeScript definitions
- Built-in polling (`tasks.wait` / `tasks.generate`), retries with `Retry-After`, and webhook HMAC verification

## Installation

```bash
npm install nsfwapi
```

Requires Node.js 18 or later.

## Quick start

Set your API key from the [NSFW API Console](https://nsfwapi.io/docs/authentication):

```bash
export NSFWAPI_KEY="sk-..."
```

Generate an image in one call:

```ts
import { NsfwApi } from 'nsfwapi';

const client = new NsfwApi(); // reads process.env.NSFWAPI_KEY

const task = await client.tasks.generate({
  model: 'seedream-5.5',
  input: {
    prompt: 'portrait of a woman in a rain-soaked neon alley, 35mm, shallow depth of field',
    aspect_ratio: '3:4',
    resolution: '2k',
  },
});

if (task.status === 'success') {
  console.log('Generated URLs:', task.output?.urls);
  console.log('Cost (USD):', task.cost);
} else {
  console.error('Task failed:', task.error, 'Refunded:', task.refunded);
}
```

## API overview

### Client configuration

```ts
const client = new NsfwApi({
  apiKey: process.env.NSFWAPI_KEY, // defaults to process.env.NSFWAPI_KEY
  baseUrl: 'https://nsfwapi.io/api/v1', // default
  timeoutMs: 30_000, // default per-request timeout
  maxRetries: 2, // retries for GET and idempotent POST on 429/5xx/network errors
});
```

### Models

```ts
const { data: models } = await client.models.list();
const model = await client.models.get('seedance-2.0');
console.log(model.input_schema, model.pricing);
```

### Tasks

```ts
// Create with an Idempotency-Key so retries never double-charge
const created = await client.tasks.create(
  {
    model: 'seedance-2.0',
    input: {
      prompt: 'a paper boat drifting down a rainy street at night, slow dolly shot',
      duration: 5,
      resolution: '720p',
      aspect_ratio: '16:9',
      generate_audio: true,
    },
    callback_url: 'https://example.com/webhooks/nsfwapi',
  },
  { idempotencyKey: crypto.randomUUID() },
);

// Poll manually or wait until completion
const done = await client.tasks.wait(created.id, {
  intervalMs: 3_000,
  timeoutMs: 600_000,
  onPoll: (t) => console.log('status:', t.status),
});

// List recent tasks with cursor pagination
const page = await client.tasks.list({ status: 'success', limit: 20 });
```

### File uploads (24-hour input hosting)

Uploading is free (requires an account balance above zero) and returns a `https://cdn.nsfwapi.io/inputs/...` URL valid for 24 hours:

```ts
// Upload from local disk, Buffer, Uint8Array, or Blob
const uploaded = await client.files.upload('./portrait.png', {
  model: 'seedance-2.0',
  field: 'reference_images',
});

// Or import from a public HTTPS URL
const imported = await client.files.uploadFromUrl('https://example.com/photos/portrait.png', {
  model: 'seedance-2.0',
  field: 'reference_images',
});

// List, inspect, or delete uploaded files
const files = await client.files.list({ kind: 'image', limit: 50 });
const file = await client.files.get(uploaded.id);
await client.files.delete(uploaded.id);
```

### Balance

```ts
const balance = await client.balance.get();
console.log(balance.balance, balance.currency, balance.key);
```

### Webhook verification

Verify incoming `X-Webhook-Timestamp` and `X-Webhook-Signature` (`v1=<hex>`) headers against the raw request body before parsing JSON:

```ts
import { verifyWebhookSignature } from 'nsfwapi';

// Example Express / Node handler using rawBody Buffer or string
const ok = verifyWebhookSignature({
  rawBody,
  headers: req.headers,
  secret: process.env.NSFWAPI_WEBHOOK_SECRET!,
  toleranceSec: 300, // reject timestamps older than 5 minutes (default)
});

if (!ok) {
  res.status(401).end('Invalid signature');
  return;
}
```

### Error handling

```ts
import { NsfwApiError, NsfwApiTimeoutError } from 'nsfwapi';

try {
  await client.tasks.create({ model: 'seedream-5.5', input: {} });
} catch (err) {
  if (err instanceof NsfwApiTimeoutError) {
    console.error('Timed out:', err.message);
  } else if (err instanceof NsfwApiError) {
    console.error(err.status, err.code, err.message, err.details, err.requestId);
  }
}
```

## Documentation

- API Docs: https://nsfwapi.io/docs
- OpenAPI Spec: https://nsfwapi.io/openapi.json
- Webhooks Guide: https://nsfwapi.io/docs/webhooks
- Remote MCP Server: https://nsfwapi.io/mcp

## License

MIT
