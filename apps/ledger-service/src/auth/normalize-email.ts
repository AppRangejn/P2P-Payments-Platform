/**
 * The one email normal form: trimmed and lower-cased with JS
 * `String.prototype.toLowerCase()`. DTOs apply it to every incoming address
 * and the lower-casing migration applies it to stored ones, so what is stored
 * is exactly what a lookup searches for. (SQL `lower()` is not used for this:
 * it depends on the database locale and folds some non-ASCII letters
 * differently from JS.)
 */
export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}
