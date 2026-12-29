/**
 * Solana transaction signatures are 64-byte values encoded in base58.
 * Character-length windows accept strings that decode to the wrong size.
 */

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Decode a base58 string. Leading `1` characters are zero bytes. */
export function decodeBase58(value: string, maxBytes?: number): Uint8Array | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  let zeros = 0;
  while (zeros < value.length && value[zeros] === '1') zeros += 1;
  if (maxBytes != null && zeros > maxBytes) return null;
  if (zeros === value.length) return new Uint8Array(zeros);
  const digits: number[] = [0];
  for (let i = zeros; i < value.length; i += 1) {
    const idx = BASE58_ALPHABET.indexOf(value[i]!);
    if (idx < 0) return null;
    let carry = idx;
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j]! * 58;
      digits[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      digits.push(carry & 0xff);
      carry >>= 8;
    }
    if (maxBytes != null && zeros + digits.length > maxBytes) return null;
  }
  const out = new Uint8Array(zeros + digits.length);
  for (let i = 0; i < digits.length; i += 1) out[out.length - 1 - i] = digits[i]!;
  return out;
}

/** True when `value` is base58 of exactly 64 bytes. */
export function isSolanaSignature(value: unknown): boolean {
  if (typeof value !== 'string' || value.length === 0) return false;
  const decoded = decodeBase58(value, 64);
  return decoded !== null && decoded.length === 64;
}
