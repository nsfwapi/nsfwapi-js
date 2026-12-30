import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  computeWebhookSignature,
  NsfwApi,
  NsfwApiError,
  NsfwApiTimeoutError,
  verifyWebhookSignature,
} from '../dist/esm/index.js';

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('NsfwApi constructor', () => {
  it('reads NSFWAPI_KEY from environment and trims trailing slashes on baseUrl', async () => {
    const prev = process.env.NSFWAPI_KEY;
    process.env.NSFWAPI_KEY = 'sk-env-key';
    try {
      let seenUrl = '';
      let seenAuth = '';
      const client = new NsfwApi({
        baseUrl: 'https://example.test/api/v1///',
        fetch: async (url, init) => {
          seenUrl = String(url);
          seenAuth = init?.headers?.Authorization ?? '';
          return jsonResponse({ balance: '10.000', currency: 'USD', key: { quota: null, used: '0.000' } });
        },
      });
      await client.balance.get();
      assert.equal(seenUrl, 'https://example.test/api/v1/balance');
      assert.equal(seenAuth, 'Bearer sk-env-key');
    } finally {
      if (prev === undefined) delete process.env.NSFWAPI_KEY;
      else process.env.NSFWAPI_KEY = prev;
    }
  });

  it('throws when no API key is configured', () => {
    const prev = process.env.NSFWAPI_KEY;
    delete process.env.NSFWAPI_KEY;
    try {
      assert.throws(() => new NsfwApi(), /Missing NSFW API key/);
    } finally {
      if (prev !== undefined) process.env.NSFWAPI_KEY = prev;
    }
  });
});

describe('Models and Balance endpoints', () => {
  it('lists and fetches models', async () => {
    const requests = [];
    const client = new NsfwApi({
      apiKey: 'sk-test',
      fetch: async (url, init) => {
        requests.push({ url: String(url), method: init?.method });
        if (String(url).endsWith('/models')) {
          return jsonResponse({
            data: [{ id: 'seedream-5.5', type: 'image', name: 'Seedream 5.5', description: 'Image model', input_schema: {}, pricing: { type: 'per_image', price: '0.035' } }],
          });
        }
        return jsonResponse({
          id: 'seedance-2.0',
          type: 'video',
          name: 'Seedance 2.0',
          description: 'Video model',
          input_schema: { type: 'object' },
          pricing: { type: 'per_second', price: '0.161' },
        });
      },
    });

    const list = await client.models.list();
    assert.equal(list.data.length, 1);
    assert.equal(list.data[0].id, 'seedream-5.5');

    const model = await client.models.get('seedance-2.0');
    assert.equal(model.type, 'video');
    assert.deepEqual(requests, [
      { url: 'https://nsfwapi.io/api/v1/models', method: 'GET' },
      { url: 'https://nsfwapi.io/api/v1/models/seedance-2.0', method: 'GET' },
    ]);
  });

  it('fetches account balance', async () => {
    const client = new NsfwApi({
      apiKey: 'sk-test',
      fetch: async () =>
        jsonResponse({
          balance: '12.345000',
          currency: 'USD',
          key: { quota: '50.000', used: '3.250000' },
        }),
    });

    const bal = await client.balance.get();
    assert.equal(bal.balance, '12.345000');
    assert.equal(bal.currency, 'USD');
    assert.equal(bal.key.quota, '50.000');
  });
});

describe('Tasks endpoints', () => {
  it('creates, gets, lists, waits and generates tasks', async () => {
    let pollCount = 0;
    let createHeaders;
    let createBody;
    let listUrl = '';

    const client = new NsfwApi({
      apiKey: 'sk-test',
      fetch: async (url, init) => {
        const u = String(url);
        if (init?.method === 'POST' && u.endsWith('/tasks')) {
          createHeaders = init.headers;
          createBody = JSON.parse(String(init.body));
          return jsonResponse(
            {
              id: 'task_01',
              model: createBody.model,
              status: 'waiting',
              input: createBody.input,
              output: null,
              error: null,
              cost: '0.035',
              refunded: false,
              created_at: '2026-12-16T00:00:00Z',
              completed_at: null,
            },
            201,
          );
        }
        if (init?.method === 'GET' && u.endsWith('/tasks/task_01')) {
          pollCount += 1;
          const status = pollCount < 2 ? 'generating' : 'success';
          return jsonResponse({
            id: 'task_01',
            model: 'seedream-5.5',
            status,
            input: { prompt: 'a lighthouse at dusk' },
            output: status === 'success' ? { urls: ['https://cdn.nsfwapi.io/results/1.png'], expires_at: '2026-12-30T00:00:00Z' } : null,
            error: null,
            cost: '0.035',
            refunded: false,
            created_at: '2026-12-16T00:00:00Z',
            completed_at: status === 'success' ? '2026-12-16T00:00:05Z' : null,
          });
        }
        if (init?.method === 'GET' && u.includes('/tasks?')) {
          listUrl = u;
          return jsonResponse({ data: [], next_cursor: 'cur_next' });
        }
        throw new Error(`Unexpected request: ${init?.method} ${u}`);
      },
    });

    const seenStatuses = [];
    const finalTask = await client.tasks.generate(
      {
        model: 'seedream-5.5',
        input: { prompt: 'a lighthouse at dusk' },
        callback_url: 'https://example.com/hook',
      },
      {
        idempotencyKey: 'idem-123',
        intervalMs: 1,
        onPoll: (t) => seenStatuses.push(t.status),
      },
    );

    assert.equal(createHeaders['Idempotency-Key'], 'idem-123');
    assert.equal(createBody.callback_url, 'https://example.com/hook');
    assert.deepEqual(seenStatuses, ['generating', 'success']);
    assert.equal(finalTask.status, 'success');
    assert.equal(finalTask.output?.urls[0], 'https://cdn.nsfwapi.io/results/1.png');

    const page = await client.tasks.list({ limit: 10, status: 'success', model: 'seedream-5.5', cursor: 'c1' });
    assert.equal(page.next_cursor, 'cur_next');
    const parsedUrl = new URL(listUrl);
    assert.equal(parsedUrl.searchParams.get('limit'), '10');
    assert.equal(parsedUrl.searchParams.get('status'), 'success');
    assert.equal(parsedUrl.searchParams.get('model'), 'seedream-5.5');
    assert.equal(parsedUrl.searchParams.get('cursor'), 'c1');
  });

  it('recovers a lost create response and surfaces a conflicting replay', async () => {
    const body = { model: 'seedream-5.5', input: { prompt: 'a lighthouse' } };
    const options = { idempotencyKey: 'saved-job-key' };
    const task = { id: 'task_saved', status: 'waiting', cost: '0.035' };
    const requests = [];
    const client = new NsfwApi({
      apiKey: 'sk-test',
      fetch: async (_url, init) => {
        requests.push(init);
        if (requests.length === 1) return new Promise(() => {});
        if (init.body !== requests[0].body) {
          return jsonResponse({ error: { code: 'idempotency_conflict', message: 'Body changed' } }, 409);
        }
        return jsonResponse(task, 200, { 'Idempotent-Replayed': 'true' });
      },
    });

    await assert.rejects(client.tasks.create(body, { ...options, timeoutMs: 20 }), NsfwApiTimeoutError);
    assert.equal(requests.length, 1);
    assert.deepEqual(await client.tasks.create(body, options), task);
    await assert.rejects(
      client.tasks.create({ ...body, input: { prompt: 'changed' } }, options),
      (err) => err instanceof NsfwApiError && err.status === 409 && err.code === 'idempotency_conflict',
    );
    assert.deepEqual(requests.map((req) => req.headers['Idempotency-Key']), Array(3).fill(options.idempotencyKey));
  });

  it('aborts and enforces strict total deadline on tasks.wait and tasks.generate even when fetch ignores AbortSignal', async () => {
    const client = new NsfwApi({
      apiKey: 'sk-test',
      fetch: async () => {
        // Intentionally ignore init.signal and resolve late, reproducing slow/stalled transports.
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return jsonResponse({
          id: 'task_slow',
          model: 'seedance-2.0',
          status: 'success',
          input: { prompt: 'a paper boat', duration: 5, resolution: '720p' },
          output: { urls: ['https://cdn.nsfwapi.io/results/late.mp4'], expires_at: null },
          error: null,
          cost: '0.805',
          refunded: false,
          created_at: '2026-12-16T00:00:00Z',
          completed_at: '2026-12-16T00:00:01Z',
        });
      },
    });

    const t0 = Date.now();
    await assert.rejects(
      () => client.tasks.wait('task_slow', { intervalMs: 10, timeoutMs: 25 }),
      (err) => err instanceof NsfwApiTimeoutError && err.code === 'timeout',
    );
    const elapsedWait = Date.now() - t0;
    assert.ok(elapsedWait < 250, `expected wait timeout < 250ms, got ${elapsedWait}ms`);

    const t1 = Date.now();
    await assert.rejects(
      () => client.tasks.generate({ model: 'seedream-5.5', input: { prompt: 'slow' } }, { timeoutMs: 25, intervalMs: 10 }),
      (err) => err instanceof NsfwApiTimeoutError && err.code === 'timeout',
    );
    const elapsedGen = Date.now() - t1;
    assert.ok(elapsedGen < 250, `expected generate timeout < 250ms, got ${elapsedGen}ms`);

    const retryClient = new NsfwApi({
      apiKey: 'sk-test',
      maxRetries: 2,
      fetch: async () => jsonResponse({ error: { code: 'model_unavailable', message: 'busy' } }, 503),
    });
    const t2 = Date.now();
    await assert.rejects(
      () => retryClient.tasks.wait('task_retry', { timeoutMs: 25, intervalMs: 10 }),
      (err) => err instanceof NsfwApiTimeoutError && err.code === 'timeout',
    );
    const elapsedRetry = Date.now() - t2;
    assert.ok(elapsedRetry < 250, `expected retry deadline timeout < 250ms, got ${elapsedRetry}ms`);

    const ac = new AbortController();
    ac.abort(new Error('cancelled-by-user'));
    await assert.rejects(() => client.tasks.wait('task_slow', { signal: ac.signal }), /cancelled-by-user/);
  });

  it('preserves shorter client.timeoutMs on individual requests inside long wait/generate calls', async () => {
    const shortClient = new NsfwApi({
      apiKey: 'sk-test',
      timeoutMs: 25,
      maxRetries: 0,
      fetch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return jsonResponse({
          id: 'task_slow',
          model: 'seedream-5.5',
          status: 'success',
          input: {},
          output: { urls: ['https://cdn.nsfwapi.io/results/1.png'], expires_at: null },
          error: null,
          cost: '0.035',
          refunded: false,
          created_at: '2026-12-16T00:00:00Z',
          completed_at: '2026-12-16T00:00:01Z',
        });
      },
    });

    const t0 = Date.now();
    await assert.rejects(
      () => shortClient.tasks.wait('task_slow', { timeoutMs: 5000, intervalMs: 10 }),
      (err) => err instanceof NsfwApiTimeoutError && err.code === 'timeout',
    );
    assert.ok(Date.now() - t0 < 250, 'wait() must not override shorter client.timeoutMs');

    const t1 = Date.now();
    await assert.rejects(
      () => shortClient.tasks.generate({ model: 'seedream-5.5', input: { prompt: 'slow' } }, { timeoutMs: 5000 }),
      (err) => err instanceof NsfwApiTimeoutError && err.code === 'timeout',
    );
    assert.ok(Date.now() - t1 < 250, 'generate() must not override shorter client.timeoutMs');
  });
});

describe('Files endpoints', () => {
  const sampleFile = {
    id: 'file_01',
    url: 'https://cdn.nsfwapi.io/inputs/usr_1/file_01.png',
    name: 'sample.png',
    kind: 'image',
    format: 'png',
    mime: 'image/png',
    size_bytes: 4,
    width: 1,
    height: 1,
    duration_ms: null,
    has_alpha: false,
    created_at: '2026-12-16T00:00:00Z',
    expires_at: '2026-12-17T00:00:00Z',
  };

  it('uploads Buffer, Uint8Array, Blob, and file path with model/field before file part', async () => {
    const capturedForms = [];
    const client = new NsfwApi({
      apiKey: 'sk-test',
      fetch: async (_url, init) => {
        assert.ok(init?.body instanceof FormData);
        const entries = [];
        for (const [k, v] of init.body.entries()) {
          entries.push([k, typeof v === 'string' ? v : v.name]);
        }
        capturedForms.push(entries);
        return jsonResponse(sampleFile, 201);
      },
    });

    await client.files.upload(Buffer.from([1, 2, 3, 4]), {
      filename: 'buf.png',
      model: 'seedance-2.0',
      field: 'reference_images',
    });
    assert.deepEqual(capturedForms[0], [
      ['model', 'seedance-2.0'],
      ['field', 'reference_images'],
      ['file', 'buf.png'],
    ]);

    await client.files.upload(new Uint8Array([9, 8, 7]), { filename: 'arr.png' });
    assert.deepEqual(capturedForms[1], [['file', 'arr.png']]);

    await client.files.upload(new Blob(['abc'], { type: 'image/png' }), { filename: 'blob.png' });
    assert.deepEqual(capturedForms[2], [['file', 'blob.png']]);

    const dir = await mkdtemp(join(tmpdir(), 'nsfwapi-test-'));
    try {
      const filePath = join(dir, 'disk-image.png');
      await writeFile(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      await client.files.upload(filePath, { model: 'seedream-5.5', field: 'image_urls' });
      assert.deepEqual(capturedForms[3], [
        ['model', 'seedream-5.5'],
        ['field', 'image_urls'],
        ['file', 'disk-image.png'],
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('supports uploadFromUrl, list, get and delete', async () => {
    const calls = [];
    const client = new NsfwApi({
      apiKey: 'sk-test',
      fetch: async (url, init) => {
        const u = String(url);
        calls.push({ method: init?.method, url: u, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (init?.method === 'POST') return jsonResponse(sampleFile, 201);
        if (init?.method === 'DELETE') return new Response(null, { status: 204 });
        if (u.includes('/files?')) return jsonResponse({ data: [sampleFile], next_cursor: null });
        return jsonResponse(sampleFile);
      },
    });

    const imported = await client.files.uploadFromUrl('https://example.com/a.png', {
      name: 'a.png',
      model: 'seedance-2.0',
      field: 'reference_images',
    });
    assert.equal(imported.id, 'file_01');
    assert.deepEqual(calls[0].body, {
      url: 'https://example.com/a.png',
      name: 'a.png',
      model: 'seedance-2.0',
      field: 'reference_images',
    });

    const list = await client.files.list({ kind: 'image', limit: 5 });
    assert.equal(list.data.length, 1);

    const got = await client.files.get('file_01');
    assert.equal(got.url, sampleFile.url);

    const deleted = await client.files.delete('file_01');
    assert.equal(deleted, undefined);
  });
});

describe('Errors, retries and timeouts', () => {
  it('parses structured NsfwApiError including details, requestId and retryAfterSeconds', async () => {
    const client = new NsfwApi({
      apiKey: 'sk-test',
      maxRetries: 0,
      fetch: async () =>
        jsonResponse(
          {
            error: {
              code: 'invalid_input',
              message: 'Validation failed.',
              details: [{ field: 'input.duration', message: 'must be <= 15' }],
            },
          },
          422,
          { 'x-request-id': 'req_abc123' },
        ),
    });

    await assert.rejects(
      () => client.tasks.create({ model: 'seedance-2.0', input: { duration: 99 } }),
      (err) => {
        assert.ok(err instanceof NsfwApiError);
        assert.equal(err.status, 422);
        assert.equal(err.code, 'invalid_input');
        assert.equal(err.requestId, 'req_abc123');
        assert.deepEqual(err.details, [{ field: 'input.duration', message: 'must be <= 15' }]);
        return true;
      },
    );
  });

  it('retries GET and idempotent POST on 429/503, but never retries non-idempotent POST', async () => {
    let getAttempts = 0;
    const client = new NsfwApi({
      apiKey: 'sk-test',
      maxRetries: 2,
      fetch: async (_url, init) => {
        if (init?.method === 'GET') {
          getAttempts += 1;
          if (getAttempts === 1) {
            return jsonResponse({ error: { code: 'rate_limited', message: 'Slow down' } }, 429, { 'Retry-After': '0' });
          }
          return jsonResponse({ balance: '1.000', currency: 'USD', key: { quota: null, used: '0.000' } });
        }
        return jsonResponse({ error: { code: 'model_unavailable', message: 'Unavailable' } }, 503);
      },
    });

    const bal = await client.balance.get();
    assert.equal(bal.balance, '1.000');
    assert.equal(getAttempts, 2);

    let postAttempts = 0;
    const postClient = new NsfwApi({
      apiKey: 'sk-test',
      maxRetries: 2,
      fetch: async () => {
        postAttempts += 1;
        return jsonResponse({ error: { code: 'model_unavailable', message: 'Unavailable' } }, 503);
      },
    });

    await assert.rejects(() => postClient.tasks.create({ model: 'seedream-5.5', input: { prompt: 'hi' } }));
    assert.equal(postAttempts, 1);

    postAttempts = 0;
    await assert.rejects(() =>
      postClient.tasks.create({ model: 'seedream-5.5', input: { prompt: 'hi' } }, { idempotencyKey: 'retry-safe' }),
    );
    assert.equal(postAttempts, 3);
  });

  it('throws NsfwApiTimeoutError when a request exceeds timeoutMs', async () => {
    const client = new NsfwApi({
      apiKey: 'sk-test',
      timeoutMs: 20,
      maxRetries: 0,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });

    await assert.rejects(
      () => client.balance.get(),
      (err) => err instanceof NsfwApiTimeoutError && err.code === 'timeout' && err.status === 0,
    );
  });
});

describe('verifyWebhookSignature', () => {
  const secret = 'whsec_test_secret_123456';
  const rawBody = JSON.stringify({ event: 'task.succeeded', data: { id: 'task_01', status: 'success' } });
  const nowSec = 1_765_900_000;

  it('accepts valid signatures with string, Buffer, plain object headers and Fetch Headers', () => {
    const sig = computeWebhookSignature(secret, nowSec, rawBody);

    assert.equal(
      verifyWebhookSignature({
        rawBody,
        headers: { 'X-Webhook-Timestamp': String(nowSec), 'X-Webhook-Signature': sig },
        secret,
        nowSec,
      }),
      true,
    );

    assert.equal(
      verifyWebhookSignature({
        rawBody: Buffer.from(rawBody, 'utf8'),
        headers: new Headers({ 'x-webhook-timestamp': String(nowSec), 'x-webhook-signature': sig }),
        secret,
        nowSec: nowSec + 120,
      }),
      true,
    );
  });

  it('rejects tampered body, wrong secret, stale timestamp, malformed timestamp and missing headers', () => {
    const sig = computeWebhookSignature(secret, nowSec, rawBody);
    const headers = { 'x-webhook-timestamp': String(nowSec), 'x-webhook-signature': sig };

    assert.equal(verifyWebhookSignature({ rawBody: rawBody + ' ', headers, secret, nowSec }), false);
    assert.equal(verifyWebhookSignature({ rawBody, headers, secret: 'whsec_wrong', nowSec }), false);
    assert.equal(verifyWebhookSignature({ rawBody, headers, secret, nowSec: nowSec + 301 }), false);
    assert.equal(verifyWebhookSignature({ rawBody, headers, secret, nowSec: nowSec - 301 }), false);
    assert.equal(verifyWebhookSignature({ rawBody, headers, secret, nowSec: nowSec + 1000, toleranceSec: 0 }), true);
    assert.equal(
      verifyWebhookSignature({
        rawBody,
        headers: { 'x-webhook-timestamp': 'not-a-number', 'x-webhook-signature': sig },
        secret,
        nowSec,
      }),
      false,
    );
    assert.equal(verifyWebhookSignature({ rawBody, headers: {}, secret, nowSec }), false);
  });
});
