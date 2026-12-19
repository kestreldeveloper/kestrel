import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { config } from '../config';
import * as schema from './schema';

export type Db = PostgresJsDatabase<typeof schema>;
/** A transaction handle or the database itself: repository functions take either. */
export type DbOrTx = Db | Parameters<Parameters<Db['transaction']>[0]>[0];

let client: ReturnType<typeof postgres> | undefined;
let db: Db | undefined;

/** Shared Postgres connection (lazy). Unit tests reach only TEST_DATABASE_URL (test/preload.ts). */
export function getDb(): Db {
  if (db) return db;
  client = postgres(config.DATABASE_URL, { max: 10, onnotice: () => {} });
  db = drizzle(client, { schema });
  return db;
}

export async function closeDb(): Promise<void> {
  const c = client;
  client = undefined;
  db = undefined;
  if (c) await c.end({ timeout: 5 });
}
