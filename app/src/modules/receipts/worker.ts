import { randomUUID } from 'node:crypto';
import type { Address, LocalAccount } from 'viem';
import { config } from '../../config';
import { sendAlert } from '../../lib/alerts';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { publicClient } from '../../lib/viem';
import { type AnchorDeps, type AnchorRun, type AnchorSettings, runAnchorJob } from './anchor';
import { loadAnchorer } from './keystore';

// Worker wiring of the anchor job: a timer every ANCHOR_EVERY_SEC, one run at a time across every worker process
// (a Redis lock renewed while the run lasts). Off when RECEIPT_ANCHOR_ADDRESS is empty. The anchorer key is decrypted
// once at boot from ANCHORER_KEYSTORE_FILE with the password in ANCHORER_PASSWORD_FILE; without both, or when they do
// not open, the job only watches (lag alerts, root checks) and a critical alert says why. Nothing secret is logged.

export const ANCHOR_LOCK_KEY = 'receipts:anchor-lock';
const LOCK_TTL_MS = 120_000;
const RELEASE_LUA = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
const RENEW_LUA = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;

export function anchorSettings(): AnchorSettings {
  return {
    lagSec: config.ANCHOR_LAG_SEC,
    maxHoursPerRun: config.ANCHOR_MAX_HOURS_PER_RUN,
    alertLagSec: config.ANCHOR_ALERT_LAG_SEC,
    stuckSec: config.ANCHOR_TX_STUCK_SEC,
    receiptTimeoutMs: 90_000,
    verifyPerRun: 6,
    unconfirmedHours: 6,
  };
}

/** The anchorer account, or null (watch only) with the reason. Errors never carry the key or the password. */
export function anchorerFromConfig(
  files: { keystore: string; password: string } = {
    keystore: config.ANCHORER_KEYSTORE_FILE,
    password: config.ANCHORER_PASSWORD_FILE,
  },
): { account: LocalAccount | null; why: string | null } {
  if (!files.keystore || !files.password)
    return { account: null, why: 'ANCHORER_KEYSTORE_FILE or ANCHORER_PASSWORD_FILE is not set' };
  try {
    return { account: loadAnchorer(files.keystore, files.password), why: null };
  } catch (e) {
    return { account: null, why: `the anchorer keystore did not open: ${(e as Error).message}` };
  }
}

/** Runs `fn` only if no other process holds the lock; null when it is held. */
async function withLock<T>(fn: () => Promise<T>): Promise<T | null> {
  const redis = getRedis();
  const token = randomUUID();
  if ((await redis.set(ANCHOR_LOCK_KEY, token, 'PX', LOCK_TTL_MS, 'NX')) !== 'OK') return null;
  const t = setInterval(() => {
    redis.eval(RENEW_LUA, 1, ANCHOR_LOCK_KEY, token, String(LOCK_TTL_MS)).catch(() => {});
  }, LOCK_TTL_MS / 3);
  try {
    return await fn();
  } finally {
    clearInterval(t);
    await redis.eval(RELEASE_LUA, 1, ANCHOR_LOCK_KEY, token).catch(() => {});
  }
}

/** Starts the anchor timer in the worker role. Returns a stop function (waits for a running pass). */
export async function startAnchorLoop(): Promise<() => Promise<void>> {
  if (!config.RECEIPT_ANCHOR_ADDRESS) {
    logger.info('receipt anchoring off (RECEIPT_ANCHOR_ADDRESS is empty)');
    return async () => {};
  }
  const { account, why } = anchorerFromConfig();
  if (!account)
    await sendAlert(
      'receipts:no-anchorer-key',
      'critical',
      `Receipt anchoring runs watch-only: ${why}. Hours are not anchored until the keystore is in place (SECURITY.md, Receipt anchoring).`,
    );
  else logger.info({ anchorer: account.address }, 'receipt anchoring on');
  const deps: AnchorDeps = {
    client: publicClient,
    account,
    anchor: config.RECEIPT_ANCHOR_ADDRESS as Address,
    chainId: config.CHAIN_ID,
    now: () => Date.now(),
    alert: sendAlert,
    settings: anchorSettings(),
  };
  let running: Promise<AnchorRun | null> | null = null;
  const pass = () => {
    if (running) return;
    running = withLock(() => runAnchorJob(deps))
      .catch((e: unknown) => {
        logger.warn({ err: String(e) }, 'anchor pass skipped (lock unavailable)');
        return null;
      })
      .then((r) => {
        if (r && r.state !== 'ok')
          logger.info({ state: r.state, reason: r.reason, nextHour: r.nextHour }, 'anchor pass');
        return r;
      })
      .finally(() => {
        running = null;
      });
  };
  pass();
  const timer = setInterval(pass, config.ANCHOR_EVERY_SEC * 1000);
  return async () => {
    clearInterval(timer);
    await running;
  };
}
