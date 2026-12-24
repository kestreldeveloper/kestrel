import { afterAll, describe, expect, test } from 'bun:test';
import { createApp } from '../../app';
import { config } from '../../config';
import { closeRedis } from '../../lib/redis';
import { catalogCache } from '../checkout/routes';
import { getProvider } from '../provider';
import { openApiDocument, webhookEvents } from './openapi';

afterAll(closeRedis);

describe('OpenAPI document', () => {
  test('is served and every documented path exists (no 404 from the router)', async () => {
    const app = createApp();
    const res = await app.request('/v1/openapi.json');
    expect(res.status).toBe(200);
    const doc = openApiDocument();
    for (const [path, ops] of Object.entries(doc.paths)) {
      for (const method of Object.keys(ops)) {
        const url = path.replace('{id}', 'x_unknown');
        const r = await app.request(url, {
          method: method.toUpperCase(),
          headers: { 'content-type': 'application/json' },
          body: method === 'get' ? undefined : '{}',
        });
        const body = (await r.json().catch(() => ({}))) as { error?: { message?: string } };
        // a real route answers 2xx, 400 or its own NOT_FOUND for an unknown id; an unmounted one is the router's 404
        expect(r.status === 404 && body.error?.message === 'Not found').toBe(false);
        expect(`${method} ${path} ${r.status}`).not.toContain(' 405');
      }
    }
  });
  test('the catalog answers with the rules of every product, and each field it sends is described', async () => {
    // a two-step card, which has every field
    const provider = getProvider();
    const real = provider.catalog;
    provider.catalog = async () =>
      (await real.call(provider)).map((p) => ({ ...p, loadFeeFlatMicros: 100_000n }));
    catalogCache.clear();
    let res: Response;
    try {
      res = await createApp().request('/v1/catalog');
    } finally {
      provider.catalog = real;
      catalogCache.clear();
    }
    const { products } = (await res.json()) as {
      products: { id: string; rules?: string; loadFeeFlatMicros?: string }[];
    };
    expect(products[0]?.loadFeeFlatMicros).toBe('100000');
    const rules = (await getProvider().catalog()).map((p) => [p.id, p.rules]);
    expect(rules.every(([, text]) => text)).toBe(true);
    expect(products.map((p) => [p.id, p.rules as string])).toEqual(rules as string[][]);
    const schema = openApiDocument().paths['/v1/catalog'].get.responses['200'].content['application/json']
      .schema as unknown as { properties: { products: { items: { properties: object } } } };
    expect(Object.keys(schema.properties.products.items.properties)).toEqual(Object.keys(products[0] ?? {}));
  });
  test('an order without its quote is described: no calls, and no deposit id or batch hash promised', () => {
    const { schema } = openApiDocument().paths['/v1/checkout/{id}'].get.responses['200'].content[
      'application/json'
    ] as unknown as { schema: { description: string; required: string[]; properties: object } };
    expect(schema.properties).toMatchObject({ quoteExpired: { type: 'boolean' }, productId: {} });
    expect(schema.required).toContain('calls');
    expect(schema.required).not.toContain('depositId');
    expect(schema.required).not.toContain('batchHash');
    expect(schema.description).toContain('`calls` is empty');
  });
  test('the batch upload names the daily limits, and the activation event promises nothing', () => {
    const text = JSON.stringify(openApiDocument().paths['/v1/orgs/{id}/batches'].post);
    expect(text).toContain(`${config.VELOCITY_CARDS_PER_DAY} cards and 2000 USD per paying wallet`);
    expect(text).toContain(`${config.VELOCITY_CARDS_PER_EMAIL_DAY} cards per recipient email`);
    expect(text).toContain('5 per network for a first order and 25 for an organization that has paid before');
    expect(JSON.stringify(webhookEvents()['card.activated'])).toContain('does not report activation');
  });
  test('says which coin is bridged from which chain', () => {
    expect(openApiDocument().paths['/v1/topup/quote'].post.summary).toContain(
      'USDC from Base, Arbitrum or Ethereum, or USDT from BNB Chain,',
    );
    expect(JSON.stringify(openApiDocument())).not.toContain('USDC or USDT');
  });
});
