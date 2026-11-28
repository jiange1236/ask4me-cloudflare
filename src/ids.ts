/** 对应 Go 的 genID / genToken / sha256Hex。 */

const B32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 base32（无填充），与 Go 的 base32.StdEncoding.WithPadding(NoPadding) 一致。 */
export function base32Encode(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffffff;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += B32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function randomBytes(n: number): Uint8Array {
  const buf = new Uint8Array(n);
  crypto.getRandomValues(buf);
  return buf;
}

/** req_xxx / evt_xxx：16 字节 base32 转小写。 */
export function genId(prefix: string): string {
  return prefix + base32Encode(randomBytes(16)).toLowerCase();
}

/** 交互 token：32 字节 base32，保持大写（与 Go 一致）。 */
export function genToken(): string {
  return base32Encode(randomBytes(32));
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  const bytes = new Uint8Array(digest);
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

/** 定长比较，避免逐字节提前返回。长度不同直接返回 false（与原版行为一致）。 */
export function timingSafeEqualString(a: string, b: string): boolean {
  const ab = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

/** Go 的 isValidRequestID：前缀 req_、长度 ≤128、仅小写字母/数字/下划线。 */
export function isValidRequestId(id: string): boolean {
  const v = id.trim();
  if (v === "") return false;
  if (v.length > 128) return false;
  if (!v.startsWith("req_")) return false;
  return /^[a-z0-9_]+$/.test(v);
}
