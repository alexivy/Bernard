import { createHash, randomBytes } from 'node:crypto';

/** Crockford Base32 (lowercase, excludes i/l/o/u to avoid lookalikes). */
export const CROCKFORD_BASE32 = '0123456789abcdefghjkmnpqrstvwxyz';

export function encodeBase32Bytes(bytes: Uint8Array, length = 8): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < bytes.length && out.length < length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5 && out.length < length) {
      bits -= 5;
      out += CROCKFORD_BASE32[(value >>> bits) & 31];
      value &= (1 << bits) - 1;
    }
  }
  if (out.length < length && bits > 0) {
    out += CROCKFORD_BASE32[(value << (5 - bits)) & 31];
  }
  return out;
}

/** Generate a prefixed short random ID (default: 40-bit Crockford Base32, e.g. `t_7k9m2x4p`). */
export function shortId(prefix: string, length = 8): string {
  const bytes = randomBytes(Math.ceil((length * 5) / 8));
  return `${prefix}_${encodeBase32Bytes(bytes, length)}`;
}

/** Generate a deterministic prefixed short ID from SHA-256 of `input`. */
export function deterministicShortId(prefix: string, input: string, length = 8): string {
  const digest = createHash('sha256').update(input).digest();
  return `${prefix}_${encodeBase32Bytes(digest, length)}`;
}

/** Display helper: show short IDs in full, abbreviate legacy 36-char UUIDs to 8 chars. */
export function displayShortId(id: string): string {
  return id.length <= 12 ? id : id.slice(0, 8);
}

/** Matches canonical task IDs: new short IDs (`t_xxxxxxxx`) or legacy 36-char UUIDs. Rejects prefixes. */
export const CANONICAL_TASK_ID_RE = /^(?:t_[0-9a-hjkmnp-tv-z]{8}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
export const BRANCH_MESSAGE_PREFIX_RE = /^(?:t_[0-9a-hjkmnp-tv-z]{8}|[0-9a-f]{12})$/;
export const BRANCH_NOTICE_ID_RE = /^(?:t_[0-9a-hjkmnp-tv-z]{8}|[0-9a-f]{12})-[0-9]{6}$/;
export const BRANCH_ACTIVITY_KEY_RE = /^(t_[0-9a-hjkmnp-tv-z]{8}|[0-9a-f-]{36})\.([1-9][0-9]{0,15})\.([A-Za-z0-9_-]{22})$/;
