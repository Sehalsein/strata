/**
 * A UUID v7 (RFC 9562): the time in milliseconds, then 74 random bits. Ids made later
 * sort later, so new rows go at the end of an index rather than anywhere in it.
 *
 * Made here rather than by the database: Postgres has `uuidv7()` only from 18, and a
 * household's own Postgres, or an older Neon project, may be older than that.
 */
export function uuidv7(now = Date.now()): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  // 48 bits of milliseconds, big-endian. Shifts are 32-bit in JS, so divide instead.
  for (let i = 5, t = now; i >= 0; i--, t = Math.floor(t / 256)) bytes[i] = t % 256;
  bytes[6] = (bytes[6]! & 0x0f) | 0x70; // version 7
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // variant 10
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
