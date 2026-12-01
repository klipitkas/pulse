import { Buffer } from 'node:buffer';

// Strict standard base64 (RFC 4648 §4, with padding), as written by Python's base64.b64encode,
// Go's base64.StdEncoding and Java's Base64.getEncoder().
const B64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Upper bound for fully decoding a base64 payload (decoded bytes). Larger payloads stay opaque. */
export const MAX_BASE64_DECODE_BYTES = 50 * 1024 * 1024;

export function isStrictBase64(s: string): boolean {
  return s.length > 0 && s.length % 4 === 0 && B64.test(s);
}

/** Decoded byte length, computed from the text alone (no decoding). Assumes isStrictBase64(s). */
export function base64ByteLength(s: string): number {
  const padding = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  return (s.length / 4) * 3 - padding;
}

/** Decodes only the first `n` bytes (rounded up to a 4-char group); never touches the rest. */
export function base64Prefix(s: string, n: number): Uint8Array {
  const chars = Math.ceil(n / 3) * 4;
  return Buffer.from(s.slice(0, chars), 'base64').subarray(0, n);
}

export function base64Decode(s: string): Uint8Array {
  return Buffer.from(s, 'base64');
}

/** Python pickle protocol 2–5 header: PROTO opcode 0x80 then the protocol number. */
export function pickleProtocol(s: string): number | null {
  if (!isStrictBase64(s)) return null;
  const head = base64Prefix(s, 2);
  if (head.length === 2 && head[0] === 0x80 && head[1]! >= 2 && head[1]! <= 5) return head[1]!;
  return null;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** Strict UTF-8 decode; null when the bytes are not valid UTF-8. */
export function utf8OrNull(bytes: Uint8Array): string | null {
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
}
