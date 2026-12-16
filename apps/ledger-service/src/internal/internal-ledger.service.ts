import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { Repository } from 'typeorm';
import { User } from '../auth/entities/user.entity';
import {
  decideCaptureTransfer,
  decidePlaceHold,
  decideReleaseHold,
} from '../ledger/application/hold-commands';
import { Currency, DomainError, parseAmount } from '../ledger/domain';
import { requestHash } from '../ledger/idempotency';
import {
  CommandResult,
  EventMetadata,
  LedgerStore,
} from '../ledger/infrastructure/ledger-store';
import {
  CaptureHoldDto,
  FxDto,
  PlaceHoldDto,
  ReleaseHoldDto,
  ResolveAccountDto,
} from './dto/internal.dto';
import { ServiceActor } from './service-token.guard';

/** Idempotency scope of the saga's keys (`transfer:<id>:hold`, ...). */
const SCOPE = 'service:payments-service';

export interface CallContext {
  actor: ServiceActor;
  idempotencyKey: string;
  correlationId: string;
}

export interface AccountRef {
  accountId: string;
  ownerId: string;
  currency: Currency;
  status: string;
}

/**
 * Ledger commands for the transfer saga (ADR 0004). Each one is a single
 * ledger transaction via LedgerStore.execute: idempotency claim, ordered
 * account locks, pure decision (application/hold-commands.ts), persistence.
 *
 * Pre-reads outside the transaction only pick which accounts to lock (a
 * hold's account and an account's currency never change); every rule,
 * including ownership, is re-checked under the locks.
 */
@Injectable()
export class InternalLedgerService {
  constructor(
    private readonly ledger: LedgerStore,
    @InjectRepository(User) private readonly users: Repository<User>,
  ) {}

  /**
   * Recipient lookup: the user's account in `currency`, opened on first need
   * (spec §4.2). Naturally idempotent (unique owner+currency), so no key.
   */
  async resolveAccount(
    dto: ResolveAccountDto,
    ctx: Omit<CallContext, 'idempotencyKey'>,
  ): Promise<AccountRef> {
    const byId = typeof dto.userId === 'string';
    const byEmail = typeof dto.email === 'string';
    if (byId === byEmail) {
      throw new BadRequestException(
        'Exactly one of userId or email is required',
      );
    }
    // The where value is always a validated string here, never an empty
    // condition that would match an arbitrary user.
    const user = await this.users.findOne({
      where: byId
        ? { id: dto.userId as string }
        : { email: dto.email as string },
      select: { id: true },
    });
    if (!user) throw new NotFoundException('User not found');
    const account = await this.ledger.openUserAccount(
      user.id,
      dto.currency,
      this.metadata(ctx),
    );
    return {
      accountId: account.accountId,
      ownerId: user.id,
      currency: account.currency,
      status: account.status,
    };
  }

  async placeHold(dto: PlaceHoldDto, ctx: CallContext): Promise<CommandResult> {
    // Parse before the transaction: a malformed amount is a 400, not stored.
    const amountMinor = parseAmount(dto.amount, dto.currency);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + dto.expiresInSeconds * 1000);
    return this.ledger.execute({
      lock: [dto.accountId],
      holds: [dto.holdId],
      idempotency: this.idempotency(ctx, [
        'place-hold',
        dto.holdId,
        dto.accountId,
        dto.amount,
        dto.currency,
        String(dto.expiresInSeconds),
        dto.reference,
      ]),
      metadata: this.metadata(ctx),
      decide: (uow) => ({
        status: 201,
        body: {
          ...decidePlaceHold(uow, {
            actorUserId: ctx.actor.userId,
            holdId: dto.holdId,
            accountId: dto.accountId,
            currency: dto.currency,
            amountMinor,
            expiresAt,
            reference: dto.reference,
            now,
          }),
          expiresAt: expiresAt.toISOString(),
        },
      }),
    });
  }

  async releaseHold(
    holdId: string,
    dto: ReleaseHoldDto,
    ctx: CallContext,
  ): Promise<CommandResult> {
    const hold = await this.ledger.findHold(holdId);
    if (!hold) throw new DomainError('HOLD_NOT_FOUND', 'Hold not found');
    return this.ledger.execute({
      lock: [hold.accountId],
      holds: [holdId],
      // The reason does not change the outcome, so it is not part of the
      // hash: a retry with the same key but another reason still replays.
      idempotency: this.idempotency(ctx, ['release-hold', holdId]),
      metadata: this.metadata(ctx),
      decide: (uow) => ({
        status: 200,
        body: decideReleaseHold(uow, {
          actorUserId: ctx.actor.userId,
          holdId,
          reason: dto.reason,
        }),
      }),
    });
  }

  async captureHold(
    holdId: string,
    dto: CaptureHoldDto,
    ctx: CallContext,
  ): Promise<CommandResult> {
    if ((dto.credit == null) !== (dto.fx == null)) {
      throw new BadRequestException('credit and fx go together');
    }
    const hold = await this.ledger.findHold(holdId);
    if (!hold) throw new DomainError('HOLD_NOT_FOUND', 'Hold not found');
    // Only to choose the fx shard currency; ownership is checked under lock.
    const sender = await this.ledger.findUserAccount(
      hold.accountId,
      ctx.actor.userId,
    );
    if (!sender) throw new DomainError('HOLD_NOT_FOUND', 'Hold not found');

    const credit = dto.credit
      ? {
          amountMinor: parseAmount(dto.credit.amount, dto.credit.currency),
          currency: dto.credit.currency,
          rate: (dto.fx as FxDto).rate,
        }
      : undefined;
    // The hold id spreads FX legs over the shards (no hot fx account).
    const fxSenderSideId = credit
      ? await this.ledger.systemAccountFor('fx', sender.currency, holdId)
      : undefined;
    const fxRecipientSideId = credit
      ? await this.ledger.systemAccountFor('fx', credit.currency, holdId)
      : undefined;
    const entryId = randomUUID();

    return this.ledger.execute({
      lock: [
        hold.accountId,
        dto.toAccountId,
        ...(fxSenderSideId ? [fxSenderSideId] : []),
        ...(fxRecipientSideId ? [fxRecipientSideId] : []),
      ],
      holds: [holdId],
      idempotency: this.idempotency(ctx, [
        'capture-hold',
        holdId,
        dto.toAccountId,
        dto.credit?.amount ?? '',
        dto.credit?.currency ?? '',
        dto.fx?.rate ?? '',
        dto.fx?.quoteId ?? '',
      ]),
      metadata: {
        ...this.metadata(ctx),
        ...(dto.fx
          ? { fx: { rate: dto.fx.rate, quoteId: dto.fx.quoteId } }
          : {}),
      },
      decide: (uow) => ({
        status: 200,
        body: decideCaptureTransfer(uow, {
          actorUserId: ctx.actor.userId,
          holdId,
          entryId,
          recipientId: dto.toAccountId,
          credit,
          now: new Date(),
          fxSenderSideId,
          fxRecipientSideId,
        }),
      }),
    });
  }

  private idempotency(ctx: CallContext, parts: string[]) {
    return {
      scope: SCOPE,
      key: ctx.idempotencyKey,
      // The acting user is part of the request: the same key for another
      // user must never replay this user's response.
      requestHash: requestHash([ctx.actor.userId, ...parts]),
    };
  }

  private metadata(
    ctx: Omit<CallContext, 'idempotencyKey'> & {
      idempotencyKey?: string;
    },
  ): EventMetadata {
    return {
      actor: { type: 'service', id: ctx.actor.service },
      onBehalfOf: ctx.actor.userId,
      correlationId: ctx.correlationId,
      ...(ctx.idempotencyKey ? { idempotencyKey: ctx.idempotencyKey } : {}),
    };
  }
}
