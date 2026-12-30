const MINUTE = 60_000;

/**
 * How long to leave a source alone after a 429: its header (seconds from now, or a time in
 * seconds since 1970), kept between a second and a day; ten minutes when it says neither.
 */
export function pauseFor(header: string | null): number {
  const n = Number(header);
  if (!(n > 0)) return 10 * MINUTE;
  const ms = n > 1e9 ? n * 1000 - Date.now() : n * 1000;
  return Math.min(Math.max(ms, 1_000), 24 * 60 * MINUTE);
}
