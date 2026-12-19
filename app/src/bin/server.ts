import { createApp } from '../app';
import { config } from '../config';

Bun.serve({ port: config.PORT, fetch: createApp().fetch });
process.stdout.write(`kestrel api on :${config.PORT} (chain ${config.CHAIN_ID})\n`);
