import {
  Injectable,
  OnModuleDestroy,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { User, UserRole } from '../users/entities/user.entity';
import { UsersService } from '../users/users.service';

export const ADMIN_TTL_SECONDS = 30 * 60;

const adminRoles = new Set<string>([
  UserRole.SUPER_ADMIN,
  UserRole.ADMIN,
  UserRole.VIEWER,
]);

export function isAdminRole(role: string) {
  return adminRoles.has(role);
}

// One current login per privileged account. Never store a bearer token or a
// password verifier in Redis. A password or role change invalidates the binding.
function binding(user: User, id: string) {
  return createHash('sha256')
    .update(JSON.stringify([user.id, user.role, user.passwordHash, id]))
    .digest('hex');
}

@Injectable()
export class AdminSessions implements OnModuleDestroy {
  private readonly redis: Redis;

  constructor(
    config: ConfigService,
    private readonly users: UsersService,
  ) {
    this.redis = new Redis({
      host: config.get<string>('REDIS_HOST') ?? 'localhost',
      port: Number(config.get('REDIS_PORT') ?? 6379),
      password: config.get<string>('REDIS_PASSWORD'),
      lazyConnect: true,
      connectTimeout: 2500,
      commandTimeout: 2500,
      maxRetriesPerRequest: 1,
      autoResendUnfulfilledCommands: false,
    });
    this.redis.on('error', () => {
      // Commands reject on loss of the session store. No local fallback.
    });
  }

  async issue(user: User) {
    if (!isAdminRole(user.role) || !user.passwordHash)
      throw new UnauthorizedException();
    const id = randomUUID();
    await this.redis.set(
      'admin:session:' + user.id,
      binding(user, id),
      'EX',
      ADMIN_TTL_SECONDS,
    );
    return id;
  }

  async check(userId: string, role: UserRole, id?: string) {
    if (!id || !userId || !isAdminRole(role)) throw new UnauthorizedException();
    const [current, saved] = await Promise.all([
      this.users.findOneById(userId),
      this.redis.get('admin:session:' + userId),
    ]);
    if (
      !current?.passwordHash ||
      current.role !== role ||
      saved !== binding(current, id)
    ) {
      throw new UnauthorizedException('Admin session expired');
    }
  }

  async revoke(userId: string, id: string) {
    const user = await this.users.findOneById(userId);
    if (!user || !id || !isAdminRole(user.role))
      throw new UnauthorizedException();
    // A logout racing with a new login must never delete the new session.
    await this.redis.eval(
      "if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end",
      1,
      'admin:session:' + userId,
      binding(user, id),
    );
  }

  onModuleDestroy() {
    this.redis.disconnect();
  }
}
