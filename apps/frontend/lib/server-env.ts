
/** Server-only configuration (read per request so one image serves any env). */
export function bffInternalUrl(): string {
  return process.env.BFF_INTERNAL_URL ?? 'http://localhost:3004';
}

export function bffPublicUrl(): string {
  return process.env.BFF_PUBLIC_URL ?? 'http://localhost:3004';
}
