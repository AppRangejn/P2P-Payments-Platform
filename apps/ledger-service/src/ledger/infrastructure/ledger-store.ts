import {
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { DataSource, EntityManager, QueryFailedError } from 'typeorm';
import {
  AccountKind,
  AccountState,
  AccountStatus,
  ActiveHold,
  applyEvent,
  CURRENT_SCHEMA_VERSION,
  Currency,
  DomainError,
  isCanonicalMinor,
  LedgerEvent,
  openAccount,
} from '../domain';
import { domainErrorResponse } from '../domain-exception.filter';
import {
  shardFor,
  SystemAccountKind,
  systemAccountCode,
} from '../application/system-accounts';
import {
  HoldRecord,
  HoldStatus,
  UnitOfWork,
} from '../application/unit-of-work';
import { balanceChanged, OutboxMessage } from '../integration-events';
import { currentTraceparent } from '../../observability/trace-context';

function traceHeaders(): Record<string, string> {
  const traceparent = currentTraceparent();
  return traceparent ? { traceparent } : {};
}

export const LEDGER_OPTIONS = Symbol('LEDGER_OPTIONS');

export interface LedgerOptions {
  /** Max wait for an account row lock; on expiry the caller gets 409. */
  lockTimeoutMs: number;
  /** Max duration of one statement; protects the pool under overload. */
  statementTimeoutMs: number;
}

/** Who caused the events; stored in event metadata (audit trail). */
export interface EventMetadata {
  actor: { type: 'user' | 'service' | 'system'; id: string };
  /** User a service acted for (service token `act.sub`). */
  onBehalfOf?: string;
  idempotencyKey?: string;
  correlationId?: string;
  causationId?: string;
  /** Audit of a converted transfer: rate and quote as priced by payments. */
  fx?: { rate: string; quoteId: string };
}

/** JSON-safe response of a command; stored for idempotent replays. */
export interface CommandResponse {
  status: number;
  body: unknown;
}

export interface CommandResult extends CommandResponse {
  /** True when returned from the idempotency store instead of executed. */
  replayed: boolean;
}

export interface LedgerCommand {
  /** Accounts the command reads or writes; locked in ascending id order. */
  lock: string[];
  /**
   * Hold ids whose stored record (any status) the decision needs; read after
   * the account locks, see UnitOfWork.holdRecord.
   */
  holds?: string[];
  idempotency?: { scope: string; key: string; requestHash: string };
  metadata: EventMetadata;
  /** Pure decision step: append events to the unit, return the response. */
  decide(uow: UnitOfWork): CommandResponse;
}

const ACCOUNT_COLUMNS = `
  "account_id", "kind", "owner_id", "currency", "status",
  "posted_minor"::text AS "posted_minor", "held_minor"::text AS "held_minor",
  "stream_version"::text AS "stream_version"`;

interface AccountRowRaw {
  account_id: string;
  kind: AccountKind;
  owner_id: string | null;
  currency: Currency;
  status: AccountStatus;
  posted_minor: string;
  held_minor: string;
  stream_version: string;
}

interface HoldRowRaw {
  hold_id: string;
  account_id: string;
  amount_minor: string;
  expires_at: Date;
  reference: string;
}

const HOLD_CLOSE_STATUS: Partial<Record<LedgerEvent['type'], string>> = {
  HoldReleased: 'released',
  HoldExpired: 'expired',
  HoldCaptured: 'captured',
};

// Postgres SQLSTATE codes that are expected under load/concurrency.
const PG = {
  lockNotAvailable: '55P03',
  deadlock: '40P01',
  serialization: '40001',
  uniqueViolation: '23505',
  foreignKeyViolation: '23503',
  checkViolation: '23514',
  queryCanceled: '57014',
  raiseException: 'P0001',
} as const;

/**
 * Persistence of the ledger: the only code that writes `events` and the
 * synchronous projections (ADR 0003). One command = one DB transaction:
 *
 *   1. claim the idempotency key (or replay the stored response);
 *   2. lock the involved `account_balances` rows in ascending id order (no
 *      deadlocks) together with their open holds, bounded by lock_timeout;
 *   3. run the pure decision (`UnitOfWork`, reducer invariants);
 *   4. double-entry gate, then batched inserts of events, postings, holds,
 *      outbox messages and the projection update (guarded by stream version);
 *   5. store the response for the idempotency key; commit.
 *
 * Statement count per command is constant (batched `unnest` inserts), not
 * proportional to the number of events, to keep lock hold times short.
 */
@Injectable()
export class LedgerStore {
  private readonly logger = new Logger('LedgerStore');
  // System account ids never change once created: cache them.
  private readonly systemIds = new Map<string, string>();

  constructor(
    private readonly dataSource: DataSource,
    @Inject(LEDGER_OPTIONS) private readonly options: LedgerOptions,
  ) {}

  // ------------------------------------------------------------------ reads

  async findUserAccount(
    accountId: string,
    ownerId: string,
  ): Promise<AccountState | undefined> {
    const rows: AccountRowRaw[] = await this.dataSource.query(
      `SELECT ${ACCOUNT_COLUMNS} FROM "account_balances"
       WHERE "account_id" = $1 AND "owner_id" = $2 AND "kind" = 'user'`,
      [accountId, ownerId],
    );
    return rows[0] ? toState(rows[0], new Map()) : undefined;
  }

  async listUserAccounts(ownerId: string): Promise<AccountState[]> {
    const rows: AccountRowRaw[] = await this.dataSource.query(
      `SELECT ${ACCOUNT_COLUMNS} FROM "account_balances"
       WHERE "owner_id" = $1 AND "kind" = 'user' ORDER BY "currency"`,
      [ownerId],
    );
    return rows.map((row) => toState(row, new Map()));
  }

  /** Id of the system account shard that pairs with `walletId`. */
  async systemAccountFor(
    kind: SystemAccountKind,
    currency: Currency,
    walletId: string,
  ): Promise<string> {
    const code = systemAccountCode(kind, currency, shardFor(walletId));
    const cached = this.systemIds.get(code);
    if (cached) return cached;
    const rows: Array<{ account_id: string }> = await this.dataSource.query(
      `SELECT "account_id" FROM "account_balances" WHERE "code" = $1`,
      [code],
    );
    if (!rows[0]) {
      // Deployment error (seed migration missing); details go to the log only.
      this.logger.error(`System account ${code} is missing`);
      throw new InternalServerErrorException();
    }
    this.systemIds.set(code, rows[0].account_id);
    return rows[0].account_id;
  }

  // ----------------------------------------------------------------- writes

  /**
   * Returns the owner's account in `currency`, opening it if needed.
   * Concurrent calls are safe: the unique (owner_id, currency) index makes
   * exactly one INSERT win; the others wait for it and read its row.
   */
  async openUserAccount(
    ownerId: string,
    currency: Currency,
    metadata: EventMetadata,
  ): Promise<AccountState> {
    return this.inTransaction(async (m) => {
      const accountId = randomUUID();
      const created: unknown[] = await m.query(
        `INSERT INTO "account_balances"
           ("account_id", "kind", "owner_id", "currency", "stream_version")
         VALUES ($1, 'user', $2, $3, 1)
         ON CONFLICT ("owner_id", "currency") DO NOTHING
         RETURNING "account_id"`,
        [accountId, ownerId, currency],
      );
      if (created.length > 0) {
        const event = openAccount({
          accountId,
          kind: 'user',
          currency,
          ownerId,
        });
        applyEvent(undefined, event); // same invariants as every stream
        const [{ global_position: position }] = await m.query(
          `INSERT INTO "events" ("event_id", "stream_id", "stream_version",
                                 "type", "schema_version", "payload", "metadata")
           VALUES ($1, $2, 1, $3, $4, $5, $6)
           RETURNING "global_position"::text AS "global_position"`,
          [
            randomUUID(),
            accountId,
            event.type,
            CURRENT_SCHEMA_VERSION[event.type],
            JSON.stringify(event.payload),
            JSON.stringify(metadata),
          ],
        );
        await m.query(
          `UPDATE "account_balances" SET "last_position" = $2
           WHERE "account_id" = $1`,
          [accountId, position],
        );
      }
      const rows: AccountRowRaw[] = await m.query(
        `SELECT ${ACCOUNT_COLUMNS} FROM "account_balances"
         WHERE "owner_id" = $1 AND "currency" = $2`,
        [ownerId, currency],
      );
      return toState(rows[0], new Map());
    });
  }

  async execute(command: LedgerCommand): Promise<CommandResult> {
    return this.inTransaction(async (m) => {
      const idem = command.idempotency;
      if (idem) {
        // Claiming the key first: a parallel duplicate blocks here until
        // this transaction ends, then replays the stored response (or, if
        // we rolled back, executes normally). Unique PK, no check-then-insert.
        const claimed: unknown[] = await m.query(
          `INSERT INTO "processed_commands"
             ("scope", "idempotency_key", "request_hash")
           VALUES ($1, $2, $3)
           ON CONFLICT DO NOTHING RETURNING 1`,
          [idem.scope, idem.key, idem.requestHash],
        );
        if (claimed.length === 0) {
          const [stored]: Array<{
            request_hash: string;
            response_status: number;
            response_body: unknown;
          }> = await m.query(
            `SELECT "request_hash", "response_status", "response_body"
             FROM "processed_commands"
             WHERE "scope" = $1 AND "idempotency_key" = $2`,
            [idem.scope, idem.key],
          );
          if (!stored) {
            // The key expired and the retention job deleted it between our
            // claim attempt and this read (only possible for a key older than
            // IDEMPOTENCY_RETENTION_HOURS). Nothing was executed; a retry
            // claims the key afresh instead of failing with a 500.
            throw new ConflictException(
              'Idempotency-Key expired while the request was processed; retry',
            );
          }
          if (stored.request_hash !== idem.requestHash) {
            throw new UnprocessableEntityException(
              'Idempotency-Key was already used for a different request',
            );
          }
          return {
            status: stored.response_status,
            body: stored.response_body,
            replayed: true,
          };
        }
      }

      const states = await this.lockAccounts(m, command.lock);
      const uow = new UnitOfWork(
        states,
        command.holds?.length ? await this.readHolds(m, command.holds) : [],
      );
      let response: CommandResponse;
      try {
        response = command.decide(uow);
      } catch (err) {
        // "Same key => same result" (invariant 5): a business rejection
        // (e.g. insufficient funds) is stored under the key like a success,
        // so a retry with the same key gets the same answer even if the
        // balance changed meanwhile. Nothing was written: `decide` is pure.
        // Without a key, or for invariant violations, the error propagates
        // and the transaction rolls back.
        const rejection =
          idem && err instanceof DomainError
            ? domainErrorResponse(err)
            : undefined;
        if (!rejection) throw err;
        response = rejection;
        uow.appended.length = 0;
      }
      if (uow.appended.length > 0) {
        await this.persist(m, uow, command.metadata);
      }

      if (idem) {
        await m.query(
          `UPDATE "processed_commands"
           SET "response_status" = $3, "response_body" = $4
           WHERE "scope" = $1 AND "idempotency_key" = $2`,
          [
            idem.scope,
            idem.key,
            response.status,
            JSON.stringify(response.body),
          ],
        );
      }
      return { ...response, replayed: false };
    });
  }

  /**
   * Unlocked pre-read of a hold, only to learn which account to lock. The
   * account of a hold never changes; its status is re-read under the lock.
   */
  async findHold(holdId: string): Promise<HoldRecord | undefined> {
    const [record] = await this.readHolds(this.dataSource.manager, [holdId]);
    return record;
  }

  /**
   * Active holds past their deadline, oldest first (uses the partial index
   * on expires_at). `excludeHoldIds` lets a run step past holds that failed,
   * so a failing head of the queue cannot hide the younger ones. Unlocked on purpose: the expiry job re-decides each one
   * under its account lock, so a stale row here costs one no-op at most.
   */
  async findExpiredHolds(
    now: Date,
    limit: number,
    excludeHoldIds: string[] = [],
  ): Promise<Array<{ holdId: string; accountId: string }>> {
    const rows: Array<{ hold_id: string; account_id: string }> =
      await this.dataSource.query(
        `SELECT "hold_id", "account_id" FROM "holds"
         WHERE "status" = 'active' AND "expires_at" <= $1
           AND "hold_id" <> ALL($3::uuid[])
         ORDER BY "expires_at" LIMIT $2`,
        [now, limit, excludeHoldIds],
      );
    return rows.map((r) => ({ holdId: r.hold_id, accountId: r.account_id }));
  }

  // --------------------------------------------------------------- internals

  private async readHolds(
    m: EntityManager,
    holdIds: string[],
  ): Promise<HoldRecord[]> {
    const rows: Array<{
      hold_id: string;
      account_id: string;
      status: HoldStatus;
    }> = await m.query(
      `SELECT "hold_id", "account_id", "status" FROM "holds"
       WHERE "hold_id" = ANY($1::uuid[])`,
      [holdIds],
    );
    return rows.map((r) => ({
      holdId: r.hold_id,
      accountId: r.account_id,
      status: r.status,
    }));
  }

  private async lockAccounts(
    m: EntityManager,
    ids: string[],
  ): Promise<AccountState[]> {
    const unique = [...new Set(ids)];
    // ORDER BY + FOR UPDATE locks rows in sorted order: every command takes
    // its locks in the same global order, so two commands cannot deadlock.
    const rows: AccountRowRaw[] = await m.query(
      `SELECT ${ACCOUNT_COLUMNS} FROM "account_balances"
       WHERE "account_id" = ANY($1::uuid[])
       ORDER BY "account_id" FOR UPDATE`,
      [unique],
    );
    // Hold rows change only under their account's lock, so this read is
    // consistent with the locked balances.
    const holdRows: HoldRowRaw[] = await m.query(
      `SELECT "hold_id", "account_id", "amount_minor"::text AS "amount_minor",
              "expires_at", "reference"
       FROM "holds"
       WHERE "account_id" = ANY($1::uuid[]) AND "status" = 'active'`,
      [unique],
    );
    const holdsByAccount = new Map<string, Map<string, ActiveHold>>();
    for (const h of holdRows) {
      const map = holdsByAccount.get(h.account_id) ?? new Map();
      map.set(h.hold_id, {
        amountMinor: storedMinor(h.amount_minor),
        expiresAt: h.expires_at,
        reference: h.reference,
      });
      holdsByAccount.set(h.account_id, map);
    }
    return rows.map((row) =>
      toState(row, holdsByAccount.get(row.account_id) ?? new Map()),
    );
  }

  private async persist(
    m: EntityManager,
    uow: UnitOfWork,
    metadata: EventMetadata,
  ): Promise<void> {
    // Double-entry gate BEFORE the first write (the DB re-checks at COMMIT).
    const postings = uow.postings();
    const appended = uow.appended;
    const eventIds = appended.map(() => randomUUID());
    const metadataJson = JSON.stringify(metadata);

    const inserted: Array<{ event_id: string; global_position: string }> =
      await m.query(
        `INSERT INTO "events" ("event_id", "stream_id", "stream_version", "type",
                               "schema_version", "payload", "metadata")
         SELECT e, s, v, t, sv, p, md
         FROM unnest($1::uuid[], $2::uuid[], $3::bigint[], $4::text[], $5::int[],
                     $6::jsonb[], $7::jsonb[])
              WITH ORDINALITY AS u(e, s, v, t, sv, p, md, ord)
         ORDER BY ord
         RETURNING "event_id", "global_position"::text AS "global_position"`,
        [
          eventIds,
          appended.map((a) => a.accountId),
          appended.map((a) => a.streamVersion),
          appended.map((a) => a.event.type),
          appended.map((a) => CURRENT_SCHEMA_VERSION[a.event.type]),
          appended.map((a) => JSON.stringify(a.event.payload)),
          appended.map(() => metadataJson),
        ],
      );
    const positionOf = new Map(
      inserted.map((row) => [row.event_id, row.global_position]),
    );
    const position = (index: number): string =>
      positionOf.get(eventIds[index]) as string;

    if (postings.length > 0) {
      await m.query(
        `INSERT INTO "postings" ("global_position", "entry_id", "account_id",
                                 "currency", "amount_minor")
         SELECT * FROM unnest($1::bigint[], $2::uuid[], $3::uuid[], $4::text[],
                              $5::bigint[])`,
        [
          postings.map((p) => position(p.eventIndex)),
          postings.map((p) => p.entryId),
          postings.map((p) => p.accountId),
          postings.map((p) => p.currency),
          postings.map((p) => p.amountMinor.toString()),
        ],
      );
    }

    await this.persistHolds(m, uow);

    // Projection update, guarded by the version we loaded under lock: if
    // anything else changed the row, the count check aborts the transaction.
    const touched = uow.touched();
    const lastPosition = new Map<string, string>();
    appended.forEach((a, i) => lastPosition.set(a.accountId, position(i)));
    const [{ updated }]: Array<{ updated: number }> = await m.query(
      `WITH v AS (
         SELECT * FROM unnest($1::uuid[], $2::bigint[], $3::bigint[], $4::text[],
                              $5::bigint[], $6::bigint[], $7::bigint[])
           AS t(account_id, posted, held, status, version, last_position, expected)
       ), u AS (
         UPDATE "account_balances" a
         SET "posted_minor" = v.posted, "held_minor" = v.held,
             "status" = v.status, "stream_version" = v.version,
             "last_position" = v.last_position, "updated_at" = now()
         FROM v
         WHERE a."account_id" = v.account_id AND a."stream_version" = v.expected
         RETURNING 1
       )
       SELECT count(*)::int AS "updated" FROM u`,
      [
        touched.map((t) => t.state.accountId),
        touched.map((t) => t.state.postedMinor.toString()),
        touched.map((t) => t.state.heldMinor.toString()),
        touched.map((t) => t.state.status),
        touched.map((t) => t.state.version),
        touched.map((t) => lastPosition.get(t.state.accountId)),
        touched.map((t) => t.expectedVersion),
      ],
    );
    if (updated !== touched.length) {
      throw new ConflictException('Concurrent update, retry the request');
    }

    const messages = touched
      .map((t) =>
        balanceChanged(
          randomUUID(),
          t.state,
          appended
            .filter((a) => a.accountId === t.state.accountId)
            .map((a) => a.event),
        ),
      )
      .filter((msg): msg is OutboxMessage => msg !== null);
    if (messages.length > 0) {
      await m.query(
        `INSERT INTO "outbox" ("event_id", "topic", "message_key", "type",
                               "schema_version", "payload", "headers")
         SELECT *, $7::jsonb
           FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[],
                       $5::int[], $6::jsonb[])`,
        [
          messages.map((msg) => msg.eventId),
          messages.map((msg) => msg.topic),
          messages.map((msg) => msg.key),
          messages.map((msg) => msg.type),
          messages.map((msg) => msg.schemaVersion),
          messages.map((msg) => JSON.stringify(msg.payload)),
          // Trace context of the ledger request that caused the change; the
          // relay forwards it as a Kafka header so consumers join the trace.
          JSON.stringify(traceHeaders()),
        ],
      );
    }
  }

  private async persistHolds(m: EntityManager, uow: UnitOfWork): Promise<void> {
    const placed: Array<{ accountId: string; event: LedgerEvent }> = [];
    const closed: Array<{ holdId: string; status: string }> = [];
    for (const { accountId, event } of uow.appended) {
      if (event.type === 'HoldPlaced') placed.push({ accountId, event });
      const status = HOLD_CLOSE_STATUS[event.type];
      if (status) {
        closed.push({
          holdId: (event.payload as { holdId: string }).holdId,
          status,
        });
      }
    }
    if (placed.length > 0) {
      await m.query(
        `INSERT INTO "holds" ("hold_id", "account_id", "amount_minor", "status",
                              "reference", "expires_at")
         SELECT h, a, amt, 'active', r, x
         FROM unnest($1::uuid[], $2::uuid[], $3::bigint[], $4::text[],
                     $5::timestamptz[]) AS u(h, a, amt, r, x)`,
        [
          placed.map((p) => holdPayload(p.event).holdId),
          placed.map((p) => p.accountId),
          placed.map((p) => holdPayload(p.event).amountMinor),
          placed.map((p) => holdPayload(p.event).reference),
          placed.map((p) => holdPayload(p.event).expiresAt),
        ],
      );
    }
    if (closed.length > 0) {
      const [{ updated }]: Array<{ updated: number }> = await m.query(
        `WITH u AS (
           UPDATE "holds" h SET "status" = v.status, "closed_at" = now()
           FROM unnest($1::uuid[], $2::text[]) AS v(hold_id, status)
           WHERE h."hold_id" = v.hold_id AND h."status" = 'active'
           RETURNING 1
         )
         SELECT count(*)::int AS "updated" FROM u`,
        [closed.map((c) => c.holdId), closed.map((c) => c.status)],
      );
      if (updated !== closed.length) {
        throw new ConflictException('Hold changed concurrently, retry');
      }
    }
  }

  /**
   * Runs `work` in one transaction with bounded lock and statement waits,
   * and maps expected Postgres failures to HTTP errors.
   */
  private async inTransaction<T>(
    work: (m: EntityManager) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.dataSource.transaction(async (m) => {
        // set_config(..., true) = SET LOCAL, but with bind parameters.
        await m.query(
          `SELECT set_config('lock_timeout', $1, true),
                  set_config('statement_timeout', $2, true)`,
          [
            `${this.options.lockTimeoutMs}ms`,
            `${this.options.statementTimeoutMs}ms`,
          ],
        );
        return work(m);
      });
    } catch (err) {
      throw this.translate(err);
    }
  }

  private translate(err: unknown): unknown {
    if (!(err instanceof QueryFailedError)) return err;
    const driver = err.driverError as { code?: string; constraint?: string };
    switch (driver.code) {
      case PG.lockNotAvailable:
        return new ConflictException('Account is busy, retry the request');
      case PG.deadlock:
      case PG.serialization:
        return new ConflictException('Concurrent update, retry the request');
      case PG.queryCanceled:
        return new ServiceUnavailableException('Ledger is busy, retry later');
      case PG.uniqueViolation:
        if (driver.constraint === 'uq_events_stream_version') {
          return new ConflictException('Concurrent update, retry the request');
        }
        // Two parallel holds with one id on different accounts: the loser
        // gets the same answer a later duplicate would get.
        if (driver.constraint === 'holds_pkey') {
          return new DomainError('HOLD_ALREADY_EXISTS', 'Hold id is already used');
        }
        break;
      case PG.foreignKeyViolation:
        // A still-valid token of a user that no longer exists.
        if (driver.constraint === 'fk_account_owner') {
          return new UnauthorizedException();
        }
        break;
      case PG.checkViolation:
      case PG.raiseException:
        // A database-level invariant caught something the application let
        // through: a bug. Nothing was committed.
        this.logger.error(
          `Ledger invariant rejected by database: ${err.message}`,
        );
        return new InternalServerErrorException();
    }
    this.logger.error(`Unexpected database error: ${err.message}`);
    return new InternalServerErrorException();
  }
}

function holdPayload(event: LedgerEvent) {
  if (event.type !== 'HoldPlaced') throw new Error('not a HoldPlaced event');
  return event.payload;
}

function toState(
  row: AccountRowRaw,
  activeHolds: Map<string, ActiveHold>,
): AccountState {
  return {
    accountId: row.account_id,
    kind: row.kind,
    currency: row.currency,
    ownerId: row.owner_id,
    status: row.status,
    postedMinor: storedMinor(row.posted_minor),
    heldMinor: storedMinor(row.held_minor),
    activeHolds,
    version: storedVersion(row.stream_version),
  };
}

/**
 * Values read back from our own tables. A malformed one means corrupted data,
 * not a bad request: report it as an invariant violation (logged 500).
 */
function storedMinor(value: string): bigint {
  if (!isCanonicalMinor(value)) {
    throw new DomainError('INVALID_EVENT_SEQUENCE', 'Corrupt stored amount');
  }
  return BigInt(value);
}

function storedVersion(value: string): number {
  const version = Number(value);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new DomainError('INVALID_EVENT_SEQUENCE', 'Corrupt stream version');
  }
  return version;
}
