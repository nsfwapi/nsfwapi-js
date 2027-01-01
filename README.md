# nsfwapi

Official Node.js and TypeScript SDK for [NSFW API](https://nsfwapi.io) — asynchronous AI image and video generation with pay-as-you-go USD billing, 24-hour input file hosting, and signed webhooks.

- Zero runtime dependencies (uses Node.js 18+ built-in `fetch`, `FormData`, and `node:crypto`)
- Dual ESM + CommonJS build with full TypeScript definitions
- Built-in polling (`tasks.wait` / `tasks.generate`), retries with `Retry-After`, and webhook HMAC verification

## Installation

Build the public GitHub tag from the application directory that contains your `package.json`. The package is currently unavailable on the public npm registry.

```bash
git clone --branch v0.1.1 --depth 1 https://github.com/nsfwapi/nsfwapi-js.git
(cd nsfwapi-js && npm install && npm run build && npm pack)
npm install ./nsfwapi-js/nsfwapi-0.1.1.tgz
```

Requires Node.js 18 or later. The examples use TypeScript and ESM. In CommonJS, load the same client with `const { NsfwApi } = require('nsfwapi')` and run asynchronous calls inside an async function.

## Quick start

Use an unexpired key with access to the model you want to run. See [Authentication](https://nsfwapi.io/docs/authentication).

```bash
export NSFWAPI_KEY="sk-..."
```

Generate one 2k image (USD 0.035 for this text-only request). For recoverable submissions, use the saved-request example under Tasks.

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
  maxRetries: 2, // retries for GET and idempotent POST on 429, 500, 502, 503, 504 or network errors
});
```

### Models

```ts
const { data: models } = await client.models.list();
const model = await client.models.get('seedance-2.0');
console.log(model.input_schema, model.pricing);
```

The list reflects your key’s model access. The [public model catalog](https://nsfwapi.io/docs/models) includes every model’s accepted inputs, combinations and prices. For example, Seedance 2.5 uses a separate request to render a successful draft.

### Tasks

Save the request body and a UUID before submitting. Run this preparation step once per intended task, in its own job directory. This five-second, text-only Seedance 2.0 request costs USD 0.805 at 720p.

```ts
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

const job = {
  idempotencyKey: randomUUID(),
  body: {
    model: 'seedance-2.0',
    input: {
      prompt: 'a paper boat drifting down a rainy street at night, slow dolly shot',
      duration: 5,
      resolution: '720p',
      aspect_ratio: '16:9',
      generate_audio: true,
    },
  },
};

await writeFile('job.json', JSON.stringify(job), { flag: 'wx', mode: 0o600 });
```

Submit the saved request. If creation times out before you receive an ID, rerun this step with the same file within the key retention window (at least 24 hours). First creation returns HTTP 201. A replay returns HTTP 200 with the original task and no second charge. The SDK returns the task body in both cases. Changing the body under the same key raises HTTP 409 (`idempotency_conflict`).

```ts
import { readFile } from 'node:fs/promises';

const { body, idempotencyKey } = JSON.parse(await readFile('job.json', 'utf8'));
const created = await client.tasks.create(body, { idempotencyKey });

// Poll manually or wait until completion
const done = await client.tasks.wait(created.id, {
  intervalMs: 3_000,
  timeoutMs: 600_000,
  onPoll: (t) => console.log('status:', t.status),
});

// List recent tasks with cursor pagination
const page = await client.tasks.list({ status: 'success', limit: 20 });
```

After a polling timeout, resume `tasks.wait` with the known task ID. A terminal `fail` returns a task with error and refund information. Starting a new paid attempt requires a new key. If you lose the key or its retention window has passed, check recent tasks before resubmitting.

Read the terminal task’s `cost` as a USD decimal string. Seedream 5.5 Layers accepts `max_images` (2–30, default 10). Seedream 5.0 Pro Layers reserves for 17 images and accepts no count input. Both settle on the number of delivered images, including the base. The API returns this rule in `pricing.settle`; the v0.1.0 TypeScript declaration omits it. Use the [billing guide](https://nsfwapi.io/docs/billing) when interpreting a hold.

Read result files from `output.urls`. Optional layer metadata follows URL order. Seedance, Wan and HappyWan may report `output.duration_seconds`. Only Seedance can return a seed. Seedance, `happywan` and `happywan-prime` support `return_last_frame` for an optional `output.last_frame_url`. HappyWan accepts 2–45 seconds or `-1` and no seed. When Prime reports `pricing.alt.input_only`, apply that rate only to reference video seconds and the regular rate to output. See [video output options](https://nsfwapi.io/docs/video-generation#other-output-options).

### File uploads (24-hour input hosting)

Uploading is free (requires an account balance above zero) and returns a `https://cdn.nsfwapi.io/inputs/...` URL valid for 24 hours:

```ts
// Upload from local disk, Buffer, Uint8Array, or Blob
const uploaded = await client.files.upload('./portrait.png', {
  model: 'seedance-2.0',
  field: 'reference_images',
});

// Or replace this example URL with your own public HTTPS image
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

To receive task events, include your public HTTPS handler URL as `callback_url` in the saved create body. Verify incoming `X-Webhook-Timestamp` and `X-Webhook-Signature` (`v1=<hex>`) headers against the raw request body before parsing JSON. Set `NSFWAPI_WEBHOOK_SECRET` to your account signing secret.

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
  } else {
    throw err;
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
