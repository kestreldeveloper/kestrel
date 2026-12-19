import type { Hono } from 'hono';
import { config } from '../../config';
import type { Env } from '../../lib/http';

// Public API description (OpenAPI 3.1). The test in openapi.test.ts fails if a path here is not served, so the
// document cannot drift ahead of the code.

const str = { type: 'string' } as const;
const micros = {
  type: 'string',
  pattern: '^\\d+$',
  description: 'USD with 6 decimals, as a string',
} as const;
const address = { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' } as const;
const call = {
  type: 'object',
  required: ['to', 'data', 'value'],
  properties: {
    to: address,
    data: { type: 'string' },
    value: { type: 'string' },
    chainId: { type: 'integer' },
  },
} as const;
const error = {
  description: 'Error',
  content: {
    'application/json': {
      schema: {
        type: 'object',
        properties: { error: { type: 'object', properties: { code: str, message: str } } },
      },
    },
  },
} as const;
const json = (schema: object) => ({ 'application/json': { schema } });

const Order = {
  type: 'object',
  required: ['orderId', 'status', 'lockedUntil', 'fees', 'pay', 'relayRequestId', 'batchHash', 'calls'],
  properties: {
    orderId: str,
    status: str,
    lockedUntil: { type: 'string', format: 'date-time' },
    fees: {
      type: 'object',
      properties: {
        cardMicros: micros,
        providerFeeMicros: micros,
        relayFeeMicros: micros,
        kestrelFeeMicros: micros,
        totalMicros: micros,
        maxTotalMicros: micros,
      },
    },
    pay: {
      type: 'object',
      properties: { asset: { enum: ['USDG', 'ETH'] }, amount: str, decimals: { type: 'integer' } },
    },
    ethUsdPrice8: str,
    relayRequestId: str,
    batchHash: str,
    calls: { type: 'array', items: call },
  },
} as const;

const Topup = {
  type: 'object',
  properties: {
    topupId: str,
    buyer: address,
    originChainId: { type: 'integer' },
    token: address,
    usdgMicros: micros,
    amountIn: str,
    decimals: { type: 'integer' },
    relayRequestId: str,
    batchHash: str,
    calls: { type: 'array', items: call },
  },
} as const;

export function openApiDocument() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Kestrel API',
      version: config.APP_VERSION,
      description:
        'Prepaid Visa and Mastercard cards paid in USDG or ETH on Robinhood Chain. The buyer signs every payment; ' +
        'Kestrel never holds the card price. Decode the returned calls before asking for a signature.',
    },
    paths: {
      '/health': { get: { summary: 'Service health', responses: { '200': { description: 'OK' } } } },
      '/v1/catalog': {
        get: {
          summary: 'Card products, the Kestrel fee and the ways to pay',
          responses: { '200': { description: 'Catalog', content: json({ type: 'object' }) } },
        },
      },
      '/v1/checkout/quote': {
        post: {
          summary: 'Price a card and build the calls the buyer signs',
          requestBody: {
            required: true,
            content: json({
              type: 'object',
              required: ['buyer', 'productId', 'amountUsd', 'recipientEmail'],
              properties: {
                buyer: address,
                productId: str,
                amountUsd: { type: 'string', pattern: '^\\d{1,6}(\\.\\d{1,2})?$' },
                recipientEmail: str,
                cardholderName: str,
                payWith: { enum: ['USDG', 'ETH'], default: 'USDG' },
              },
            }),
          },
          responses: {
            '201': { description: 'Order built', content: json(Order) },
            '400': error,
            '409': error,
            '503': error,
          },
        },
      },
      '/v1/checkout/{id}': {
        get: {
          summary: 'An order',
          parameters: [{ name: 'id', in: 'path', required: true, schema: str }],
          responses: { '200': { description: 'Order', content: json(Order) }, '404': error },
        },
      },
      '/v1/topup/quote': {
        post: {
          summary:
            'Move USDC or USDT from Base, Arbitrum, Ethereum or BNB Chain into USDG on Robinhood Chain',
          requestBody: {
            required: true,
            content: json({
              type: 'object',
              required: ['buyer', 'originChainId', 'amountUsd'],
              properties: { buyer: address, originChainId: { enum: [1, 56, 8453, 42161] }, amountUsd: str },
            }),
          },
          responses: {
            '201': { description: 'Top-up built', content: json(Topup) },
            '400': error,
            '503': error,
          },
        },
      },
      '/v1/checkout/{id}/submitted': {
        post: {
          summary:
            'Report the payment transaction(s): one hash for USDG, two for ETH. The server checks them on chain.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: str }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['txHashes'],
                  properties: {
                    txHashes: { type: 'array', items: str, minItems: 1, maxItems: 2 },
                    userOpHash: str,
                  },
                },
              },
            },
          },
          responses: {
            '202': { description: 'Recorded; the landed check is queued' },
            '404': { description: 'No such order' },
            '409': { description: 'Not waiting for a payment, or the hash belongs to another order' },
          },
        },
      },
      '/v1/topup/{id}': {
        get: {
          summary: 'A top-up',
          parameters: [{ name: 'id', in: 'path', required: true, schema: str }],
          responses: { '200': { description: 'Top-up', content: json(Topup) }, '404': error },
        },
      },
    },
  };
}

export function apiDocs(app: Hono<Env>): void {
  app.get('/v1/openapi.json', (c) => {
    c.header('cache-control', 'public, max-age=300');
    return c.json(openApiDocument());
  });
}
