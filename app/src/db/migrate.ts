import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../../drizzle', import.meta.url));

/**
 * Waits this long for a table lock, then fails instead of queueing: an ALTER behind a long-running query would
 * otherwise hold every later query on that table (the whole API) until it gets the lock (r1b-ops-16). deploy.sh runs
 * migrations before switching, so a timeout only fails the deploy, and running it again is safe.
 */
export const MIGRATION_LOCK_TIMEOUT = 10_000; // milliseconds

/** Applies app/drizzle in order (drizzle's journal makes it a no-op when up to date). */
export async function runMigrations(url: string): Promise<void> {
  const client = postgres(url, {
    max: 1,
    onnotice: () => {},
    connection: { lock_timeout: MIGRATION_LOCK_TIMEOUT },
  });
  try {
    await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_DIR });
  } finally {
    await client.end({ timeout: 5 });
  }
}
