import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { DataSource, EntityManager } from 'typeorm';
import { LedgerClient } from '../ledger-client/ledger-client';
import { InvalidAmountError, formatMinor } from '../money/money';
import { writeOutbox } from '../outbox/write-outbox';
import { CreateTransferDto } from '../transfers/dto/create-transfer.dto';
import {
  canonicalize,
  hashTransferRequest,
} from '../transfers/transfer-request';
import { TransferRow, toTransferView } from '../transfers/transfer-view';
import { CreateResult, TransfersService } from '../transfers/transfers.service';
import {
  CreateSplitBillDto,
  PaySplitShareDto,
} from './dto/create-split-bill.dto';
import {
  CanonicalBill,
  SplitRuleError,
  assertDueInFuture,
  canonicalizeBill,
  hashBill,
} from './split-domain';
import { BillRow, BillView, ShareRow, toBillView } from './split-view';

export interface SplitContext {
  userId: string;
  /** Verified `email` claim of the caller. */
  email: string;
  idempotencyKey: string;
  correlationId: string;
  traceparent?: string;
}

export interface ListQuery {
  role?: 'initiator' | 'participant';
  limit: number;
  /** Opaque keyset cursor from a previous page. */
  cursor?: string;
}

export interface BillPage {
  items: BillView[];
  nextCursor: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Shares joined with the one non-failed transfer paying them (if any).
const SHARE_SELECT = `
  SELECT s.*, (SELECT t.id FROM transfers t
                WHERE t.split_share_id = s.id AND t.state <> 'FAILED') AS transfer_id
    FROM split_shares s`;

@Injectable()
export class SplitService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly ledger: LedgerClient,
    private readonly transfers: TransfersService,
  ) {}

  /**
   * Creates a bill exactly once per (initiator, Idempotency-Key).
   *
   * Order matters: (1) validate and canonicalise, (2) look the key up BEFORE
   * any ledger call, so a retry never resolves participants again, (3)
   * resolve every participant in ledger (HTTP, never inside the DB
   * transaction), (4) one transaction: `INSERT ... ON CONFLICT DO NOTHING` +
   * shares + the `SplitBillCreated` outbox row, only on the insert branch.
   * Parallel duplicates both pass (2) and resolve, but the unique index lets
   * exactly one insert; the loser reads the winner's row.
   */
  async create(
    dto: CreateSplitBillDto,
    ctx: SplitContext,
  ): Promise<{ bill: BillView; replayed: boolean }> {
    let canonical: CanonicalBill;
    try {
      canonical = canonicalizeBill(dto, ctx.email);
    } catch (e) {
      if (e instanceof InvalidAmountError) {
        throw new BadRequestException(e.message);
      }
      if (e instanceof SplitRuleError) {
        throw new UnprocessableEntityException(e.message);
      }
      throw e;
    }
    const hash = hashBill(canonical);

    const earlier = await this.replay(ctx, hash);
    if (earlier) return { bill: earlier, replayed: true };

    // Only a NEW bill must fall due in the future (a replay is answered above).
    try {
      assertDueInFuture(canonical, new Date());
    } catch (e) {
      if (e instanceof SplitRuleError) {
        throw new UnprocessableEntityException(e.message);
      }
      throw e;
    }

    const userIds = await this.resolveParticipants(canonical, ctx);

    const result = await this.dataSource.transaction(
      'READ COMMITTED',
      async (tx) => {
        const billId = randomUUID();
        const inserted: BillRow[] = await tx.query(
          `INSERT INTO split_bills
             (id, initiator_id, initiator_email, idempotency_key, request_hash,
              currency, total_minor, title, due_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (initiator_id, idempotency_key) DO NOTHING
           RETURNING *`,
          [
            billId,
            ctx.userId,
            ctx.email,
            ctx.idempotencyKey,
            hash,
            canonical.currency,
            canonical.totalMinor.toString(),
            canonical.title,
            canonical.dueAt,
          ],
        );
        if (inserted.length === 0) {
          const winner = await this.findByKey(tx, ctx);
          if (!winner) {
            throw new Error('Idempotency conflict without a stored bill');
          }
          return { bill: winner, replayed: true };
        }
        const shares: { id: string; userId: string; amountMinor: bigint }[] =
          [];
        for (let i = 0; i < canonical.shares.length; i++) {
          const share = canonical.shares[i];
          const id = randomUUID();
          await tx.query(
            `INSERT INTO split_shares
               (id, bill_id, position, participant_user_id, participant_email,
                amount_minor, next_reminder_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [
              id,
              billId,
              i,
              userIds[i],
              share.email,
              share.amountMinor.toString(),
              // The first reminder is due when the bill falls due.
              canonical.dueAt,
            ],
          );
          shares.push({
            id,
            userId: userIds[i],
            amountMinor: share.amountMinor,
          });
        }
        await this.writeEvent(tx, 'SplitBillCreated', billId, ctx, {
          billId,
          initiatorId: ctx.userId,
          currency: canonical.currency,
          total: formatMinor(canonical.totalMinor, canonical.currency),
          dueAt: canonical.dueAt ? canonical.dueAt.toISOString() : null,
          shares: shares.map((s) => ({
            shareId: s.id,
            userId: s.userId,
            amount: formatMinor(s.amountMinor, canonical.currency),
          })),
        });
        return { bill: inserted[0], replayed: false };
      },
    );

    if (result.replayed && result.bill.request_hash !== hash) {
      throw new UnprocessableEntityException(
        'Idempotency-Key was already used with a different request',
      );
    }
    const view = await this.load(result.bill.id, ctx.userId);
    if (!view) throw new Error('Created bill is not readable');
    return { bill: view, replayed: result.replayed };
  }

  /**
   * Pays one share: an ordinary transfer from the participant to the
   * initiator, linked to the share (ADR 0013).
   *
   * The share row is locked FOR UPDATE, so parallel payers of one share queue
   * here; the transfer is then inserted in the SAME transaction. Backstop: a
   * partial unique index allows one non-failed transfer per share (a second
   * attempt with another key is 409). The idempotency hash includes the share
   * id, so one key cannot be replayed for a different share. A replay of a key
   * whose payment already settled the share still returns that transfer.
   */
  async pay(
    billId: string,
    shareId: string,
    dto: PaySplitShareDto,
    ctx: Omit<SplitContext, 'email'>,
  ): Promise<CreateResult> {
    let outcome: { row: TransferRow; replayed: boolean; hash: string };
    try {
      outcome = await this.dataSource.transaction(
        'READ COMMITTED',
        async (tx) => {
          const rows: (ShareRow & {
            currency: CreateTransferDto['currency'];
            initiator_email: string;
          })[] = await tx.query(
            `SELECT s.*, b.currency, b.initiator_email
               FROM split_shares s JOIN split_bills b ON b.id = s.bill_id
              WHERE s.id = $1 AND s.bill_id = $2
                FOR UPDATE OF s`,
            [shareId, billId],
          );
          const share = rows[0];
          // Someone else's share and a missing one are the same 404.
          if (!share || share.participant_user_id !== ctx.userId) {
            throw new NotFoundException('Share not found');
          }
          const request = canonicalize({
            fromWalletId: dto.fromWalletId,
            toWalletIdentifier: share.initiator_email,
            amount: formatMinor(BigInt(share.amount_minor), share.currency),
            currency: share.currency,
            toCurrency: share.currency,
          });
          const hash = hashTransferRequest(request, shareId);
          const tctx = { ...ctx, ownerId: ctx.userId, splitShareId: shareId };
          if (share.status === 'PAID') {
            const earlier = await this.transfers.findByKey(
              tx,
              ctx.userId,
              ctx.idempotencyKey,
            );
            if (earlier && earlier.request_hash === hash) {
              return { row: earlier, replayed: true, hash };
            }
            throw new ConflictException('Share is already paid');
          }
          // Lock order (ultrareview finding): the saga's COMPLETED transaction
          // takes transfer row -> bill row -> share row. We already hold the
          // share row, so we must never WAIT for a transfer row: INSERT ...
          // ON CONFLICT on a live transfer blocks while the saga has that row
          // updated-but-uncommitted, and the saga blocks on our share lock
          // (40P01). A plain read never blocks (MVCC), and under the share
          // lock nobody else can insert a transfer for this share, so when no
          // live transfer is visible the INSERT below cannot wait on one.
          const live: TransferRow[] = await tx.query(
            `SELECT * FROM transfers
              WHERE split_share_id = $1 AND state <> 'FAILED'`,
            [shareId],
          );
          if (live[0]) {
            // The same caller retrying the same key gets that transfer back
            // (a different request body is refused as 422 after the
            // transaction); anything else is a second payment attempt.
            if (
              live[0].owner_id === ctx.userId &&
              live[0].idempotency_key === ctx.idempotencyKey
            ) {
              return { row: live[0], replayed: true, hash };
            }
            throw new ConflictException('Share is already being paid');
          }
          const created = await this.transfers.createInTx(
            tx,
            request,
            hash,
            tctx,
          );
          return { ...created, hash };
        },
      );
    } catch (e) {
      // uq_transfers_live_share: another payment for this share is live.
      if (isUniqueViolation(e)) {
        throw new ConflictException('Share is already being paid');
      }
      throw e;
    }
    if (outcome.replayed && outcome.row.request_hash !== outcome.hash) {
      throw new UnprocessableEntityException(
        'Idempotency-Key was already used with a different request',
      );
    }
    return {
      transfer: toTransferView(outcome.row, [], new Date()),
      replayed: outcome.replayed,
    };
  }

  /** One bill, only for its initiator or a participant: else the same 404. */
  async get(id: string, userId: string): Promise<BillView> {
    const view = await this.load(id, userId);
    if (!view) throw new NotFoundException('Split bill not found');
    return view;
  }

  /**
   * My bills, newest first, keyset-paged on (created_at, id). The cursor
   * carries the timestamp as text with microseconds, because a JS Date would
   * truncate it and could skip or repeat a row at a page edge.
   */
  async list(userId: string, q: ListQuery): Promise<BillPage> {
    const params: unknown[] = [userId];
    const mine =
      q.role === 'initiator'
        ? 'b.initiator_id = $1'
        : q.role === 'participant'
          ? `EXISTS (SELECT 1 FROM split_shares s
               WHERE s.bill_id = b.id AND s.participant_user_id = $1)`
          : `(b.initiator_id = $1 OR EXISTS (SELECT 1 FROM split_shares s
               WHERE s.bill_id = b.id AND s.participant_user_id = $1))`;
    let keyset = '';
    if (q.cursor !== undefined) {
      const [ts, id] = q.cursor.split('|');
      if (!ts || !id || !UUID.test(id) || !validCursorTime(ts)) {
        throw new BadRequestException('Invalid cursor');
      }
      params.push(ts, id);
      keyset = `AND (b.created_at, b.id) < ($2::timestamptz, $3::uuid)`;
    }
    params.push(q.limit + 1);
    const rows: (BillRow & { cursor_ts: string })[] =
      await this.dataSource.query(
        `SELECT b.*, to_char(b.created_at AT TIME ZONE 'UTC',
                  'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
           FROM split_bills b
          WHERE ${mine} ${keyset}
          ORDER BY b.created_at DESC, b.id DESC
          LIMIT $${params.length}`,
        params,
      );
    const page = rows.slice(0, q.limit);
    const shares = await this.sharesOf(page.map((b) => b.id));
    const items = page.map((b) =>
      toBillView(b, shares.get(b.id) ?? [], userId),
    );
    const last = page[page.length - 1];
    return {
      items,
      nextCursor:
        rows.length > q.limit && last ? `${last.cursor_ts}|${last.id}` : null,
    };
  }

  private async replay(
    ctx: SplitContext,
    hash: string,
  ): Promise<BillView | undefined> {
    const existing = await this.findByKey(this.dataSource.manager, ctx);
    if (!existing) return undefined;
    if (existing.request_hash !== hash) {
      throw new UnprocessableEntityException(
        'Idempotency-Key was already used with a different request',
      );
    }
    return this.load(existing.id, ctx.userId);
  }

  private async findByKey(
    em: EntityManager,
    ctx: SplitContext,
  ): Promise<BillRow | undefined> {
    const rows: BillRow[] = await em.query(
      `SELECT * FROM split_bills WHERE initiator_id = $1 AND idempotency_key = $2`,
      [ctx.userId, ctx.idempotencyKey],
    );
    return rows[0];
  }

  private async load(
    id: string,
    userId: string,
  ): Promise<BillView | undefined> {
    const bills: BillRow[] = await this.dataSource.query(
      `SELECT * FROM split_bills WHERE id = $1`,
      [id],
    );
    const bill = bills[0];
    if (!bill) return undefined;
    const shares = (await this.sharesOf([id])).get(id) ?? [];
    const allowed =
      bill.initiator_id === userId ||
      shares.some((s) => s.participant_user_id === userId);
    return allowed ? toBillView(bill, shares, userId) : undefined;
  }

  private async sharesOf(ids: string[]): Promise<Map<string, ShareRow[]>> {
    const byBill = new Map<string, ShareRow[]>();
    if (ids.length === 0) return byBill;
    const rows: ShareRow[] = await this.dataSource.query(
      `${SHARE_SELECT} WHERE s.bill_id = ANY($1::uuid[]) ORDER BY s.bill_id, s.position`,
      [ids],
    );
    for (const r of rows) {
      const list = byBill.get(r.bill_id) ?? [];
      list.push(r);
      byBill.set(r.bill_id, list);
    }
    return byBill;
  }

  /**
   * Asks ledger who each participant is. An unknown email, or two emails of
   * one user, fails the WHOLE bill (422, without saying which one);
   * ledger being unreachable is 503 (retry with the same key). Per-user rate
   * limiting bounds email probing (ADR 0013).
   */
  private async resolveParticipants(
    bill: CanonicalBill,
    ctx: SplitContext,
  ): Promise<string[]> {
    const call = { ownerId: ctx.userId, correlationId: ctx.correlationId };
    const ids = await Promise.all(
      bill.shares.map(async (s) => {
        const outcome = await this.ledger.resolveByEmail(
          s.email,
          bill.currency,
          call,
        );
        if (outcome.kind === 'transient') {
          throw new ServiceUnavailableException(
            'Ledger is unavailable, retry with the same Idempotency-Key',
          );
        }
        const ownerId =
          outcome.kind === 'ok' &&
          typeof outcome.body === 'object' &&
          outcome.body !== null
            ? (outcome.body as { ownerId?: unknown }).ownerId
            : undefined;
        if (typeof ownerId !== 'string' || !UUID.test(ownerId)) {
          // One message for every unresolved participant: no per-position
          // oracle for probing which emails are registered.
          throw new UnprocessableEntityException(
            'one or more participants cannot be used',
          );
        }
        return ownerId.toLowerCase();
      }),
    );
    if (new Set(ids).size !== ids.length || ids.includes(ctx.userId)) {
      throw new UnprocessableEntityException(
        'participants must be distinct users other than the initiator',
      );
    }
    return ids;
  }

  private async writeEvent(
    tx: EntityManager,
    type: string,
    aggregateId: string,
    ctx: Pick<SplitContext, 'correlationId' | 'traceparent'>,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const headers: Record<string, string> = {
      'correlation-id': ctx.correlationId,
    };
    if (ctx.traceparent) headers.traceparent = ctx.traceparent;
    await writeOutbox(tx, {
      type,
      key: aggregateId,
      payload,
      headers,
    });
  }
}

function isUniqueViolation(e: unknown): boolean {
  const code =
    (e as { code?: string; driverError?: { code?: string } })?.driverError
      ?.code ?? (e as { code?: string })?.code;
  return code === '23505';
}

/**
 * Keyset cursor time: the exact shape the list query emits, and a real
 * calendar instant. `Date.parse` alone accepts "2024-02-30" (rolls over to
 * March) which Postgres rejects, so round-trip the millisecond part.
 */
function validCursorTime(ts: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(ts)) {
    return false;
  }
  const ms = ts.slice(0, 23) + 'Z';
  const d = new Date(ms);
  return !Number.isNaN(d.getTime()) && d.toISOString() === ms;
}
