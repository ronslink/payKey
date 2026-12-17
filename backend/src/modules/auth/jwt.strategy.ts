import { ExtractJwt, Strategy } from 'passport-jwt';
import { PassportStrategy } from '@nestjs/passport';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AdminSessions, isAdminRole } from './admin-sessions.service';
import type { UserRole } from '../users/entities/user.entity';
import { getJwtSecret } from './jwt.config';

interface JwtUser {
  sessionId?: string;
  userId: string;
  email: string;
  tier: string;
  role: UserRole;
  employerId?: string; // For WORKER role: ID of the employer User
  workerId?: string; // For WORKER role: ID of the Worker profile
}

interface JwtPayload {
  jti?: string;
  email: string;
  sub: string;
  tier: string;
  role: UserRole;
  employerId?: string;
  workerId?: string;
  userId?: string; // Sometimes used redundantly
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    configService: ConfigService,
    private readonly sessions: AdminSessions,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      algorithms: ['HS256'],
      secretOrKey: getJwtSecret(configService),
    });
  }

  async validate(payload: JwtPayload): Promise<JwtUser> {
    if (isAdminRole(payload.role)) {
      await this.sessions.check(payload.sub, payload.role, payload.jti);
    }
    return {
      ...(payload.jti ? { sessionId: payload.jti } : {}),
      userId: payload.sub, // 'sub' is standard, but we also put 'userId' in payload
      email: payload.email,
      tier: payload.tier,
      role: payload.role,
      employerId: payload.employerId,
      workerId: payload.workerId,
    };
  }
}
