/**
 * `next=` targets come from the URL, so they are attacker-controlled. Only a
 * same-origin absolute PATH is accepted; anything else falls back (open
 * redirect protection). Rejects "//host", "/\\host", schemes and control chars.
 */
export function safeNext(raw: string | null | undefined, fallback = '/wallets'): string {
  if (!raw || raw.length > 512) return fallback;
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return fallback;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\\]/.test(raw)) return fallback;
  // Never bounce back into the auth pages.
  if (/^\/(login|register|session)(\/|\?|$)/.test(raw)) return fallback;
  return raw;
}
