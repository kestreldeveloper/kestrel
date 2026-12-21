import { createApp } from '../app';
import { config } from '../config';
import { serveOptions } from '../serve';

Bun.serve(serveOptions(createApp().fetch));
process.stdout.write(`kestrel api on ${config.LISTEN_HOST}:${config.PORT} (chain ${config.CHAIN_ID})\n`);
