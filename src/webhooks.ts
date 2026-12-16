import { createHmac, timingSafeEqual } from 'node:crypto';
import type { VerifyWebhookSignatureParams, WebhookHeaders } from './types.js';

function readHeader(headers: WebhookHeaders, targetName: string): string | undefined {
  const lower = targetName.toLowerCase();
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return headers.get(lower) ?? undefined;
  }
  const record = headers as Record<string, string | string[] | undefined>;
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === lower) {
      if (Array.isArray(value)) return value[0];
      return value;
    }
  }
  return undefined;
}

function toBuffer(rawBody: string | Buffer | Uint8Array): Buffer {
  if (typeof rawBody === 'string') return Buffer.from(rawBody, 'utf8');
  if (Buffer.isBuffer(rawBody)) return rawBody;
  return Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
}

/**
 * Compute the `X-Webhook-Signature` header value (`v1=<hex>`) for a timestamp and raw body.
 */
export function computeWebhookSignature(
  secret: string,
  timestamp: string | number,
  rawBody: string | Buffer | Uint8Array,
): string {
  const bodyBuf = toBuffer(rawBody);
  const signed = Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), bodyBuf]);
  return `v1=${createHmac('sha256', secret).update(signed).digest('hex')}`;
}

/**
 * Verify an incoming NSFW API webhook request using `X-Webhook-Timestamp` and `X-Webhook-Signature`.
 *
 * Signature format: `v1=<hex>` where `<hex> = HMAC-SHA256(secret, `${timestamp}.${rawBody}`)`.
 * Always pass the raw request body bytes or exact UTF-8 string before JSON parsing.
 */
export function verifyWebhookSignature(params: VerifyWebhookSignatureParams): boolean {
  const { rawBody, headers, secret, toleranceSec = 300, nowSec } = params;
  if (!secret) return false;

  const ts = readHeader(headers, 'x-webhook-timestamp');
  const sig = readHeader(headers, 'x-webhook-signature');
  if (!ts || !sig) return false;
  if (!/^\d+$/.test(ts)) return false;

  if (toleranceSec > 0) {
    const now = nowSec ?? Date.now() / 1000;
    if (Math.abs(now - Number(ts)) > toleranceSec) return false;
  }

  const expected = Buffer.from(computeWebhookSignature(secret, ts, rawBody), 'utf8');
  const got = Buffer.from(sig, 'utf8');
  return got.length === expected.length && timingSafeEqual(got, expected);
}
