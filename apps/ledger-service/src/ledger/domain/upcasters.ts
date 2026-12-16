import { DomainError } from './errors';
import { CURRENT_SCHEMA_VERSION, LedgerEvent, LedgerEventType } from './events';

/**
 * Event schema versioning (spec §5).
 *
 * Stored events are never rewritten. When a payload shape changes, the type's
 * version in CURRENT_SCHEMA_VERSION is bumped and an upcaster `vN → vN+1` is
 * registered here. Every reader (write path, replay, admin log) passes raw
 * rows through `upcast`, so the rest of the code only ever sees the current
 * shape. Upcasters are chained, so an event several versions old still works.
 *
 * Every event type is still at v1, so the registry is empty; the mechanism is
 * covered by unit tests with a synthetic registry.
 */

/** An event as read from storage, before upcasting. */
export interface StoredEventData {
  type: string;
  schemaVersion: number;
  payload: unknown;
}

/** Transforms a payload of version N into version N + 1. Must be pure. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Upcaster = (payload: any) => unknown;

export type UpcasterRegistry = Partial<
  Record<string, Readonly<Record<number, Upcaster>>>
>;

export const UPCASTERS: UpcasterRegistry = {};

function hasOwn(object: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

export function upcast(
  raw: StoredEventData,
  registry: UpcasterRegistry = UPCASTERS,
  currentVersions: Readonly<Record<string, number>> = CURRENT_SCHEMA_VERSION,
): LedgerEvent {
  // Own-property lookups only: 'toString', '__proto__', 'constructor' etc.
  // must not resolve to Object.prototype members and pass as event types.
  const current = hasOwn(currentVersions, raw.type)
    ? currentVersions[raw.type]
    : undefined;
  if (current === undefined) {
    throw new DomainError(
      'UNKNOWN_EVENT_TYPE',
      `Unknown event type ${raw.type}`,
    );
  }
  if (!Number.isInteger(raw.schemaVersion) || raw.schemaVersion < 1) {
    throw new DomainError(
      'UNKNOWN_EVENT_VERSION',
      `${raw.type} has invalid schema version ${raw.schemaVersion}`,
    );
  }
  // Written by newer code than this instance (e.g. during a rolling deploy):
  // refuse instead of misreading it.
  if (raw.schemaVersion > current) {
    throw new DomainError(
      'UNKNOWN_EVENT_VERSION',
      `${raw.type} v${raw.schemaVersion} is newer than supported v${current}`,
    );
  }

  // Upcasters get a private copy: even a buggy (mutating) upcaster cannot
  // alter the caller's stored record.
  let payload =
    raw.schemaVersion < current ? structuredClone(raw.payload) : raw.payload;
  for (let version = raw.schemaVersion; version < current; version++) {
    const steps = hasOwn(registry, raw.type) ? registry[raw.type] : undefined;
    const step = steps && hasOwn(steps, version) ? steps[version] : undefined;
    if (!step) {
      throw new DomainError(
        'UNKNOWN_EVENT_VERSION',
        `No upcaster for ${raw.type} v${version} -> v${version + 1}`,
      );
    }
    payload = step(payload);
  }
  return { type: raw.type as LedgerEventType, payload } as LedgerEvent;
}
