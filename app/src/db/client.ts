import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { config } from '../config';
import * as schema from './schema';

export type Db = PostgresJsDatabase<typeof schema>;
/** A transaction handle or the database itself: repository functions take either. */
export type DbOrTx = Db | Parameters<Parameters<Db['transaction']>[0]>[0];

let client: ReturnType<typeof postgres> | undefined;
let db: Db | undefined;

/**
 * How long a new connection may take before its queries fail and the job retries. The client's default is 30 s: a
 * connection cut while it is being opened held one query, and with it one order, for that long. Set before first use.
 */
export const dbSettings = { url: () => config.DATABASE_URL, connectTimeoutS: 5 };

/** Shared Postgres connection (lazy). Unit tests reach only TEST_DATABASE_URL (test/preload.ts). */
export function getDb(): Db {
  if (db) return db;
  client = postgres(dbSettings.url(), {
    max: 10,
    connect_timeout: dbSettings.connectTimeoutS,
    onnotice: () => {},
  });
  db = drizzle(client, { schema });
  return db;
}

export async function closeDb(): Promise<void> {
  const c = client;
  client = undefined;
  db = undefined;
  if (c) await c.end({ timeout: 5 });
}
