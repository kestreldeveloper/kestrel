import { config } from '../config';
import { runMigrations } from '../db/migrate';

await runMigrations(config.DATABASE_URL);
process.stdout.write('migrations applied\n');
