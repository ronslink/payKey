import { UnauthorizedException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { decode, verify } from 'jsonwebtoken';
import { JwksClient } from 'jwks-rsa';

// The Access application enforces MFA. Verify its assertion independently at
// the origin, including when a privileged login uses a shared API endpoint.
export class AdminAccess {
  private readonly operators = new Map<string, string>();
  private readonly issuer: string;
  private readonly audience: string;
  private readonly keys?: JwksClient;

  constructor(config: ConfigService) {
    const team = config.get<string>('CF_ACCESS_TEAM') ?? '';
    this.audience = config.get<string>('CF_ACCESS_AUD') ?? '';
    const operators = config.get<string>('CF_ACCESS_OPERATORS') ?? '';
    this.issuer = 'https://' + team + '.cloudflareaccess.com';
    if (!team && !this.audience && !operators) return;
    if (
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(team) ||
      !/^[0-9a-f]{64}$/.test(this.audience)
    ) {
      throw new Error('Invalid Cloudflare Access team or application audience');
    }
    for (const pair of operators.split(',')) {
      const [id, email, ...rest] = pair.trim().toLowerCase().split('=');
      if (
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ||
        !email ||
        !/^[^\s@,=]+@[^\s@,=]+$/.test(email) ||
        rest.length ||
        this.operators.has(id) ||
        [...this.operators.values()].includes(email)
      ) {
        throw new Error('Invalid Cloudflare Access operator mapping');
      }
      this.operators.set(id, email);
    }
    this.keys = new JwksClient({
      jwksUri: this.issuer + '/cdn-cgi/access/certs',
      timeout: 3000,
      cache: true,
      cacheMaxAge: 300000,
      cacheMaxEntries: 4,
      rateLimit: true,
      jwksRequestsPerMinute: 10,
    });
  }

  async requireOperator(
    userId: string,
    token?: string,
  ): Promise<string | undefined> {
    if (!this.keys) return;
    const denied = new UnauthorizedException(
      'Administrator verification required',
    );
    const email = this.operators.get(userId);
    if (!email || typeof token !== 'string' || !token || token.length > 8192)
      throw denied;
    try {
      // Only a bounded key ID is consumed before verification. Both the JWKS
      // URL and expected algorithm are fixed independently of request data.
      const header = decode(token, { complete: true })?.header;
      if (
        header?.alg !== 'RS256' ||
        typeof header.kid !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(header.kid)
      )
        throw denied;
      const key = await this.keys.getSigningKey(header.kid);
      const claims = verify(token, key.getPublicKey(), {
        algorithms: ['RS256'],
        issuer: this.issuer,
        audience: this.audience,
      });
      if (
        typeof claims === 'string' ||
        claims.type !== 'app' ||
        typeof claims.email !== 'string' ||
        claims.email.toLowerCase() !== email ||
        typeof claims.sub !== 'string' ||
        !claims.sub.trim() ||
        typeof claims.exp !== 'number' ||
        typeof claims.iat !== 'number' ||
        claims.iat > Math.floor(Date.now() / 1000) + 30 ||
        claims.exp <= claims.iat
      )
        throw denied;
      return claims.sub;
    } catch {
      throw denied;
    }
  }
}
