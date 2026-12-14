import { randomBytes } from 'node:crypto';

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * RFC 9562 UUID version 7: a 48-bit Unix-millisecond timestamp followed by
 * random bits. Time-ordered (compact B-tree indexes) and generated in the
 * application, so related rows can reference each other before insertion.
 *
 * @param {number} [timestampMs] Defaults to Date.now().
 */
export function uuidv7(timestampMs = Date.now()) {
  const bytes = randomBytes(16);
  let ts = BigInt(timestampMs);
  for (let i = 5; i >= 0; i -= 1) {
    bytes[i] = Number(ts & 0xffn);
    ts >>= 8n;
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70; // version 7
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
