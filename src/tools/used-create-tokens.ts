import { tokenLifetimeMs } from "../reports/change-token";

/**
 * Keys of the previews this replica created a destination from. Beacon forgets a key when the
 * destination is deleted, so without this the same preview could create it again.
 */
const used = new Map<string, number>();

export function rememberCreated(idempotencyKey: string): void {
  const now = Date.now();
  for (const [key, expiresAt] of used) {
    if (now >= expiresAt) used.delete(key);
  }
  used.set(idempotencyKey, now + tokenLifetimeMs);
}

export function wasCreated(idempotencyKey: string): boolean {
  return used.has(idempotencyKey);
}
