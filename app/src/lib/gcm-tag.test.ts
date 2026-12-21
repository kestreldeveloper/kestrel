import { describe, expect, test } from 'bun:test';
import { batchKeySettings, decryptEmail, encryptEmail } from '../modules/batches/crypto';
import { decryptSecret, encryptSecret, webhookKeySettings } from '../modules/webhooks/crypto';

// AES-GCM accepts a tag cut down to its first 4 bytes unless the tag length is pinned: a cut tag is easier to forge.
const KEY = '11'.repeat(32); // not-a-key: test-only constant
const cutTag = (enc: string): string => {
  const parts = enc.split('.');
  const tag = Buffer.from(parts[parts.length - 1] as string, 'base64url');
  parts[parts.length - 1] = tag.subarray(0, 4).toString('base64url');
  return parts.join('.');
};

describe('stored secrets refuse a shortened GCM tag', () => {
  test('webhook signing secret', () => {
    const real = webhookKeySettings.key;
    webhookKeySettings.key = () => KEY;
    try {
      const enc = encryptSecret('whsec_example', 'wh_1');
      expect(decryptSecret(enc, 'wh_1')).toBe('whsec_example');
      expect(() => decryptSecret(cutTag(enc), 'wh_1')).toThrow();
    } finally {
      webhookKeySettings.key = real;
    }
  });

  test('batch recipient email', () => {
    const real = batchKeySettings.key;
    batchKeySettings.key = () => KEY;
    try {
      const enc = encryptEmail('a@example.com', 'b_1', 1);
      expect(decryptEmail(enc, 'b_1', 1)).toBe('a@example.com');
      expect(() => decryptEmail(cutTag(enc), 'b_1', 1)).toThrow();
    } finally {
      batchKeySettings.key = real;
    }
  });
});
