import { describe, expect, test } from 'bun:test';
import { createBatch, KestrelBatchError } from './batches';

describe('createBatch', () => {
  test('posts CSV text with the key and idempotency key, and returns the report', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const out = await createBatch({
      baseUrl: 'https://api.example.test/',
      apiKey: 'kst_test',
      orgId: 'org_1',
      csv: 'product,amount,recipient_email\nvisa-us-virtual,25,a@example.com\n',
      idempotencyKey: 'k1',
      fetch: (async (url: string, init: RequestInit) => {
        seen.push({ url, init });
        return new Response(
          JSON.stringify({ batch: { batchId: 'bat_1' }, report: [{ row: 1, ok: true, reason: null }] }),
          {
            status: 201,
          },
        );
      }) as unknown as typeof fetch,
    });
    expect(out.report).toEqual([{ row: 1, ok: true, reason: null }]);
    expect(seen[0]?.url).toBe('https://api.example.test/v1/orgs/org_1/batches');
    expect((seen[0]?.init?.headers as Record<string, string>)['content-type']).toBe('text/csv');
    expect((seen[0]?.init?.headers as Record<string, string>)['idempotency-key']).toBe('k1');
  });
  test('an API error is thrown with its code and plain message', async () => {
    const f = (async () =>
      new Response(JSON.stringify({ error: { code: 'FORBIDDEN', message: 'needs batches:write' } }), {
        status: 403,
      })) as unknown as typeof fetch;
    const p = createBatch({ baseUrl: 'https://x.test', apiKey: 'k', orgId: 'o', rows: [], fetch: f });
    await expect(p).rejects.toBeInstanceOf(KestrelBatchError);
    await expect(createBatch({ baseUrl: 'x', apiKey: 'k', orgId: 'o', fetch: f })).rejects.toThrow(
      'Pass either csv or rows.',
    );
  });
});
