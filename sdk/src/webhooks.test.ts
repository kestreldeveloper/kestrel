import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { parseSignatureHeader, signWebhook, verifyWebhook } from './index';

// The same cases the Python port replays (sdk-python/tests/webhook_vectors.json, made by gen_webhook_vectors.ts).
type Case = {
  name: string;
  secret: string;
  header: string | null;
  body: string;
  now: number;
  tolerance: number;
  expect: boolean;
};
const doc = JSON.parse(
  readFileSync(new URL('../../sdk-python/tests/webhook_vectors.json', import.meta.url), 'utf8'),
) as { secret: string; t: number; body: string; header: string; cases: Case[] };

describe('verifyWebhook', () => {
  test('signs the shared vector', async () => {
    expect(await signWebhook(doc.secret, doc.t, doc.body)).toBe(doc.header);
    expect(await signWebhook(doc.secret, doc.t, new TextEncoder().encode(doc.body))).toBe(doc.header);
  });

  test('gives the shared verdicts, for string and byte bodies', async () => {
    expect(doc.cases.length).toBeGreaterThanOrEqual(20);
    for (const c of doc.cases) {
      expect(`${c.name}: ${await verifyWebhook(c.secret, c.header, c.body, c.tolerance, c.now)}`).toBe(
        `${c.name}: ${c.expect}`,
      );
      const bytes = new TextEncoder().encode(c.body);
      expect(await verifyWebhook(c.secret, c.header, bytes, c.tolerance, c.now)).toBe(c.expect);
    }
  });

  test('uses the clock and a 300 s tolerance by default', async () => {
    const now = Math.floor(Date.now() / 1000);
    const h = await signWebhook(doc.secret, now - 10, doc.body);
    expect(await verifyWebhook(doc.secret, h, doc.body)).toBe(true);
    const old = await signWebhook(doc.secret, now - 400, doc.body);
    expect(await verifyWebhook(doc.secret, old, doc.body)).toBe(false);
  });

  test('parses the header', () => {
    expect(parseSignatureHeader('t=1')).toBeNull();
    expect(parseSignatureHeader(`t=5,v1=${'a'.repeat(64)}`)).toEqual({ t: 5, v1: ['a'.repeat(64)] });
  });
});
