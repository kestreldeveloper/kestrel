import { createCipheriv, randomBytes, scryptSync } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { bytesToHex, concat, type Hex, keccak256, toHex } from 'viem';
import { getDb } from '../../db/client';
import { orders } from '../../db/schema';

// Test support for the receipt tests (no app code imports it): landed orders straight into the orders table, and a
// Web3 v3 keystore written the way `cast wallet new` writes one (scrypt, aes-128-ctr), with a small scrypt cost.

let seq = 0;
const word = (seed: string) => keccak256(toHex(seed)).toLowerCase() as Hex;

export async function resetReceiptTables(): Promise<void> {
  await getDb().execute(sql`TRUNCATE receipt_leaves, receipt_hours`);
}

/** One landed order (USDG unless payWith says ETH); `landedAt` null makes it a built, unlanded order. */
export async function insertOrder(o: {
  landedAt: Date | null;
  payer?: string;
  payWith?: 'USDG' | 'ETH';
  amountIn?: bigint;
  fee?: bigint;
  txHash?: string | null;
}): Promise<string> {
  seq++;
  const id = `ord_${randomBytes(16).toString('hex')}`;
  const amountIn = o.amountIn ?? 52_330_000n + BigInt(seq);
  const fee = o.fee ?? 750_000n;
  const at = new Date((o.landedAt ?? new Date()).getTime() - 120_000);
  await getDb()
    .insert(orders)
    .values({
      id,
      status: o.landedAt ? 'landed' : 'built',
      payerAddress: (o.payer ?? '0x1111111111111111111111111111111111111111').toLowerCase(),
      productId: 'visa-us-virtual',
      amountMicros: 50_000_000n,
      providerFeeMicros: 2_250_000n,
      relayFeeMicros: 80_000n,
      kestrelFeeMicros: 750_000n,
      payWith: o.payWith ?? 'USDG',
      amountIn,
      total: amountIn + fee,
      totalMicros: 53_080_000n,
      maxTotalMicros: 55_080_000n,
      originChain: 4663,
      originAsset: 'USDG',
      relayRequestId: word(`rr-${id}`),
      providerInvoiceId: `inv_${id}`,
      invoiceExpiresAt: new Date(at.getTime() + 30 * 60_000),
      lockedUntil: new Date(at.getTime() + 20 * 60_000),
      recipientEmailHash: word('email'),
      txHash: o.txHash === undefined ? word(`tx-${id}`) : o.txHash,
      landedAt: o.landedAt,
      createdAt: at,
      updatedAt: at,
    });
  return id;
}

/** A v3 keystore of `privateKey` under `password` (scrypt n = 2^12 so tests stay fast). */
export function encryptKeystore(privateKey: Uint8Array, address: string, password: string): string {
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const n = 4096;
  const dk = scryptSync(Buffer.from(password, 'utf8'), salt, 32, { N: n, r: 8, p: 1 });
  const c = createCipheriv('aes-128-ctr', dk.subarray(0, 16), iv);
  const ct = Buffer.concat([c.update(Buffer.from(privateKey)), c.final()]);
  const mac = keccak256(concat([bytesToHex(dk.subarray(16, 32)), bytesToHex(ct)])).slice(2);
  return JSON.stringify({
    version: 3,
    id: crypto.randomUUID(),
    address: address.toLowerCase().replace(/^0x/, ''),
    crypto: {
      cipher: 'aes-128-ctr',
      cipherparams: { iv: iv.toString('hex') },
      ciphertext: ct.toString('hex'),
      kdf: 'scrypt',
      kdfparams: { dklen: 32, n, r: 8, p: 1, salt: salt.toString('hex') },
      mac,
    },
  });
}
