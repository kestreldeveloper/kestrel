import pino from 'pino';
import { config } from '../config';

export const logger = pino({
  level: config.LOG_LEVEL,
  base: { role: config.ROLE },
  redact: {
    paths: [
      'authorization',
      'cookie',
      '*.authorization',
      '*.cookie',
      '*.signature',
      '*.privateKey',
      '*.cvv',
      '*.number',
      '*.email',
      // BACKLOG 108: card details and card codes never reach a log line, at any of the first three depths
      'cvv',
      'number',
      'expMonth',
      'expYear',
      'codes',
      'otp',
      '*.expMonth',
      '*.expYear',
      '*.codes',
      '*.otp',
      '*.*.cvv',
      '*.*.number',
      '*.*.expMonth',
      '*.*.expYear',
      '*.*.codes',
      '*.*.otp',
      'req.headers.authorization',
      'req.headers.cookie',
    ],
    censor: '[redacted]',
  },
});
