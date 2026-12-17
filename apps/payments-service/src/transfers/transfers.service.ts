import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { DataSource, EntityManager } from 'typeorm';
import { InvalidAmountError, formatMinor } from '../money/money';
import { CreateTransferDto } from './dto/create-transfer.dto';
import {
  TransferRequest,
  canonicalize,
  hashTransferRequest,
} from './transfer-request';
import {
  TransferRow,
  TransferStepRow,
  TransferView,
  toTransferView,
} from './transfer-view';

export const EVENTS_TOPIC = 'payments.events.v1';

export interface CreateContext {
  ownerId: string;
  idempotencyKey: string;
  correlationId: string;
  /** Validated W3C trace context to carry into events, if the caller sent one. */
  traceparent?: string;
  /** Set only by Split Bill: the share this transfer pays (ADR 0013). */
  splitShareId?: string;
}

export interface CreateResult {
  transfer: TransferView;
  /** True when an earlier request with the same key already created it. */
  replayed: boolean;
}

@Injectable()
export class TransfersService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService,
  ) {}

  /**
   * Creates a transfer (saga start) exactly once per (owner, Idempotency-Key).
   *
   * The key is enforced by the unique index, not by check-then-insert:
   * `INSERT … ON CONFLICT DO NOTHING` makes parallel duplicates queue on the
   * index; the loser's statement returns no row once the winner commits, and
   * it then reads the winner's row (READ COMMITTED: every statement sees
   * what has been committed by then; under REPEATABLE READ that read would
   * miss the row). The `TransferCreated` outbox row is written in the same
   * transaction and ONLY on the insert branch, so a replay emits no event.
   */
  async create(
    dto: CreateTransferDto,
    ctx: CreateContext,
  ): Promise<CreateResult> {
    let request: TransferRequest;
    try {
      request = canonicalize(dto);
    } catch (e) {
      if (e instanceof InvalidAmountError) {
        throw new BadRequestException(e.message);
      }
      throw e;
    }
    const hash = hashTransferRequest(request, ctx.splitShareId);

    const { row, replayed } = await this.dataSource.transaction(
      'READ COMMITTED',
      (tx) => this.createInTx(tx, request, hash, ctx),
    );

    // Same key, different request: refuse instead of answering for another
    // operation (compared after the transaction; nothing was written).
    if (replayed && row.request_hash !== hash) {
      throw new UnprocessableEntityException(
        'Idempotency-Key was already used with a different request',
      );
    }
    return { transfer: toTransferView(row, [], new Date()), replayed };
  }

  /**
   * The insert-or-find body of `create`, runnable inside a caller's
   * transaction (Split Bill locks the share row first, then calls this, so
   * "share is unpaid" and "transfer inserted" are one atomic step).
   */
  async createInTx(
    tx: EntityManager,
    request: TransferRequest,
    hash: string,
    ctx: CreateContext,
  ): Promise<{ row: TransferRow; replayed: boolean }> {
    const deadlineSeconds = this.config.getOrThrow<number>(
      'SAGA_DEADLINE_SECONDS',
    );
    const inserted = await this.insertIfAbsent(
      tx,
      randomUUID(),
      request,
      hash,
      deadlineSeconds,
      ctx,
    );
    if (inserted) {
      await this.writeCreatedEvent(tx, inserted, ctx);
      return { row: inserted, replayed: false };
    }
    const existing = await this.findByKey(tx, ctx.ownerId, ctx.idempotencyKey);
    if (!existing) {
      // Impossible unless rows are deleted behind our back (they are
      // never purged): fail loudly instead of guessing.
      throw new Error('Idempotency conflict without a stored transfer');
    }
    return { row: existing, replayed: true };
  }

  /**
   * Status of one transfer. The owner is part of the query, so someone else's
   * transfer and a missing one are the same 404 (no enumeration).
   */
  async getStatus(id: string, ownerId: string): Promise<TransferView> {
    const rows: TransferRow[] = await this.dataSource.query(
      `SELECT * FROM transfers WHERE id = $1 AND owner_id = $2`,
      [id, ownerId],
    );
    if (rows.length === 0) throw new NotFoundException('Transfer not found');
    const steps: TransferStepRow[] = await this.dataSource.query(
      `SELECT step, attempt, outcome, error_code, started_at, finished_at
         FROM transfer_steps WHERE transfer_id = $1
        ORDER BY started_at, id`,
      [id],
    );
    return toTransferView(rows[0], steps, new Date());
  }

  private async insertIfAbsent(
    tx: EntityManager,
    id: string,
    r: TransferRequest,
    hash: string,
    deadlineSeconds: number,
    ctx: CreateContext,
  ): Promise<TransferRow | undefined> {
    // Raw parameterised SQL: ON CONFLICT … RETURNING is explicit and the
    // deadline uses the database clock like every other timestamp here.
    const rows: TransferRow[] = await tx.query(
      `INSERT INTO transfers
         (id, owner_id, idempotency_key, request_hash, correlation_id,
          from_wallet_id, to_identifier, amount_minor, currency, to_currency,
          deadline_at, traceparent, split_share_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
               now() + ($11 * interval '1 second'), $12, $13)
       ON CONFLICT (owner_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [
        id,
        ctx.ownerId,
        ctx.idempotencyKey,
        hash,
        ctx.correlationId,
        r.fromWalletId,
        r.toIdentifier,
        r.amountMinor.toString(),
        r.currency,
        r.toCurrency,
        deadlineSeconds,
        ctx.traceparent ?? null,
        ctx.splitShareId ?? null,
      ],
    );
    return rows[0];
  }

  async findByKey(
    tx: EntityManager,
    ownerId: string,
    key: string,
  ): Promise<TransferRow | undefined> {
    const rows: TransferRow[] = await tx.query(
      `SELECT * FROM transfers WHERE owner_id = $1 AND idempotency_key = $2`,
      [ownerId, key],
    );
    return rows[0];
  }

  private async writeCreatedEvent(
    tx: EntityManager,
    row: TransferRow,
    ctx: CreateContext,
  ): Promise<void> {
    // No recipient email in the event (PII on the bus); consumers learn the
    // recipient id from later events once the saga has resolved it.
    const payload = {
      transferId: row.id,
      ownerId: row.owner_id,
      fromWalletId: row.from_wallet_id,
      amount: formatMinor(BigInt(row.amount_minor), row.currency),
      currency: row.currency,
      toCurrency: row.to_currency,
    };
    const headers: Record<string, string> = {
      'correlation-id': ctx.correlationId,
    };
    if (ctx.traceparent) headers.traceparent = ctx.traceparent;
    await tx.query(
      `INSERT INTO outbox
         (event_id, topic, message_key, type, schema_version, payload, headers)
       VALUES ($1, $2, $3, 'TransferCreated', 1, $4::jsonb, $5::jsonb)`,
      [
        randomUUID(),
        EVENTS_TOPIC,
        row.id,
        JSON.stringify(payload),
        JSON.stringify(headers),
      ],
    );
  }
}
