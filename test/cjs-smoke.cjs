const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const {
  NsfwApi,
  NsfwApiError,
  computeWebhookSignature,
  verifyWebhookSignature,
} = require('../dist/cjs/index.js');

describe('CommonJS build smoke test', () => {
  it('loads exports via require() and verifies webhooks', () => {
    assert.equal(typeof NsfwApi, 'function');
    assert.equal(typeof NsfwApiError, 'function');
    const secret = 'whsec_cjs';
    const ts = 1765900000;
    const body = '{"event":"test","data":{"test":true}}';
    const sig = computeWebhookSignature(secret, ts, body);
    assert.equal(
      verifyWebhookSignature({
        rawBody: body,
        headers: { 'x-webhook-timestamp': String(ts), 'x-webhook-signature': sig },
        secret,
        nowSec: ts,
      }),
      true,
    );
  });
});
