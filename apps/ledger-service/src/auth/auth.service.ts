import {
  ConflictException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { QueryFailedError, Repository } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { User } from './entities/user.entity';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import {
  ACCESS_TOKEN,
  REFRESH_TOKEN,
  TOKEN_KEYS,
  TokenKeyMaterial,
} from './token-keys';

interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

// Valid bcrypt hash (cost 10) of a random string: only used to equalise login
// timing for unknown emails; it matches no real password.
const DUMMY_PASSWORD_HASH =
  '$2b$10$2iO0xOpTueCKH8aDy8/tGOyh0QdDD5rO.GeEF0iN/3G7qZVwu5.Hy';

@Injectable()
export class AuthService {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly jwt: JwtService,
    @Inject(TOKEN_KEYS) private readonly keys: TokenKeyMaterial,
  ) {}

  async register(dto: RegisterDto): Promise<TokenPair> {
    const existing = await this.users.findOne({ where: { email: dto.email } });
    if (existing) {
      throw new ConflictException('Email вже зареєстровано');
    }
    const passwordHash = await bcrypt.hash(dto.password, 10);
    let user: User;
    try {
      user = await this.users.save(
        this.users.create({ email: dto.email, passwordHash }),
      );
    } catch (err) {
      // Two parallel registrations both pass the findOne above; the UNIQUE
      // index decides the winner. The loser is a conflict, not a 500.
      if (
        err instanceof QueryFailedError &&
        (err.driverError as { code?: string } | undefined)?.code === '23505'
      ) {
        throw new ConflictException('Email вже зареєстровано');
      }
      throw err;
    }
    return this.issueTokens(user);
  }

  async login(dto: LoginDto): Promise<TokenPair> {
    const user = await this.users.findOne({ where: { email: dto.email } });
    // Always run one bcrypt comparison, even for an unknown email, so the
    // response time does not reveal whether the account exists.
    const valid = await bcrypt.compare(
      dto.password,
      user?.passwordHash ?? DUMMY_PASSWORD_HASH,
    );
    if (!user || !valid) {
      throw new UnauthorizedException('Невірний email або пароль');
    }
    return this.issueTokens(user);
  }

  /**
   * Revokes the session's refresh token. Idempotent and silent: an invalid,
   * expired or already rotated token is not an error (no oracle, and the
   * caller wants to be logged out either way). The conditional UPDATE only
   * clears the hash if it is still this token's, so a stale logout cannot
   * kill a newer session.
   */
  async logout(refreshToken: string): Promise<void> {
    let payload: { sub?: unknown };
    try {
      payload = this.jwt.verify(refreshToken, {
        secret: this.keys.refreshSecret,
        algorithms: [REFRESH_TOKEN.algorithm],
        issuer: REFRESH_TOKEN.issuer,
        audience: REFRESH_TOKEN.audience,
      });
    } catch {
      return;
    }
    if (typeof payload.sub !== 'string') return;
    await this.users.update(
      { id: payload.sub, refreshTokenHash: refreshTokenHash(refreshToken) },
      { refreshTokenHash: null },
    );
  }

  async refresh(refreshToken: string): Promise<TokenPair> {
    let payload: { sub?: unknown };
    try {
      // Pinned algorithm/issuer/audience: an access token (ES256, other aud)
      // can never be used as a refresh token, and vice versa (ADR 0005).
      payload = this.jwt.verify(refreshToken, {
        secret: this.keys.refreshSecret,
        algorithms: [REFRESH_TOKEN.algorithm],
        issuer: REFRESH_TOKEN.issuer,
        audience: REFRESH_TOKEN.audience,
      });
    } catch {
      throw new UnauthorizedException('Невалідний refresh token');
    }
    if (typeof payload.sub !== 'string') {
      throw new UnauthorizedException('Невалідний refresh token');
    }
    const user = await this.users.findOne({ where: { id: payload.sub } });
    if (!user || !user.refreshTokenHash) {
      throw new UnauthorizedException('Refresh token відкликано');
    }
    // F4: rotation is one conditional UPDATE: it succeeds only if the stored
    // hash is still the one of the presented token. A rotated (older) token
    // no longer matches, and of two parallel refreshes with the same token
    // exactly one wins; the other gets 401 instead of a second valid pair.
    const pair = this.signTokens(user);
    const rotated = await this.users.update(
      { id: user.id, refreshTokenHash: refreshTokenHash(refreshToken) },
      { refreshTokenHash: refreshTokenHash(pair.refreshToken) },
    );
    if (rotated.affected !== 1) {
      throw new UnauthorizedException('Refresh token відкликано');
    }
    return pair;
  }

  /** Login/register: a new pair replaces (revokes) any earlier refresh token. */
  private async issueTokens(user: User): Promise<TokenPair> {
    const pair = this.signTokens(user);
    user.refreshTokenHash = refreshTokenHash(pair.refreshToken);
    await this.users.save(user);
    return pair;
  }

  private signTokens(user: User): TokenPair {
    // Access: ES256, verifiable by every service with the public key only.
    const accessToken = this.jwt.sign(
      { sub: user.id, email: user.email, role: user.role },
      {
        privateKey: this.keys.signing.privateKey,
        algorithm: ACCESS_TOKEN.algorithm,
        keyid: this.keys.signing.kid,
        issuer: ACCESS_TOKEN.issuer,
        audience: ACCESS_TOKEN.audience,
        expiresIn: this.keys.accessTtl,
      },
    );
    // Refresh: only ledger ever verifies it, so a symmetric secret of its own
    // is enough. `jwtid` makes every refresh token unique, even two issued in
    // the same second.
    const refreshToken = this.jwt.sign(
      { sub: user.id },
      {
        secret: this.keys.refreshSecret,
        algorithm: REFRESH_TOKEN.algorithm,
        issuer: REFRESH_TOKEN.issuer,
        audience: REFRESH_TOKEN.audience,
        jwtid: randomUUID(),
        expiresIn: this.keys.refreshTtl,
      },
    );
    return { accessToken, refreshToken };
  }
}

/**
 * F4: the stored value for refresh-token revocation. The starter used
 * bcrypt, which reads only the first 72 bytes: for a JWT that is the header
 * and the start of the payload, identical for every token of a user, so any
 * old token matched. A refresh token is a long random-ish signed value (not
 * a password), so a fast full-length SHA-256 is the right tool: no brute
 * force concern, and equality can be checked in the UPDATE itself.
 */
function refreshTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
