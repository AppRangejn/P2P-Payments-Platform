import {
  ConflictException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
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
    const user = await this.users.save(
      this.users.create({ email: dto.email, passwordHash }),
    );
    return this.issueTokens(user);
  }

  async login(dto: LoginDto): Promise<TokenPair> {
    const user = await this.users.findOne({ where: { email: dto.email } });
    if (!user) {
      throw new UnauthorizedException('Невірний email або пароль');
    }
    const valid = await bcrypt.compare(dto.password, user.passwordHash);
    if (!valid) {
      throw new UnauthorizedException('Невірний email або пароль');
    }
    return this.issueTokens(user);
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
    const matches = await bcrypt.compare(refreshToken, user.refreshTokenHash);
    if (!matches) {
      throw new UnauthorizedException('Refresh token відкликано');
    }
    return this.issueTokens(user);
  }

  private async issueTokens(user: User): Promise<TokenPair> {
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
    user.refreshTokenHash = await bcrypt.hash(refreshToken, 10);
    await this.users.save(user);
    return { accessToken, refreshToken };
  }
}
