import type { IncomingMessage, ServerResponse } from 'http';
import { INestApplication } from '@nestjs/common';
import { json, urlencoded } from 'express';
import type { Request, Response, NextFunction } from 'express';

// Nest validation walks nested objects recursively. Bound depth first, without
// recursing here or changing the raw bytes used by signed webhooks.
function limitBodyDepth(req: Request, res: Response, next: NextFunction) {
  const pending: [unknown, number][] = [[req.body, 1]];
  while (pending.length) {
    const [item, depth] = pending.pop()!;
    if (item === null || typeof item !== 'object') continue;
    if (depth > 32) {
      res.status(400).json({ message: 'Request nesting limit exceeded' });
      return;
    }
    for (const child of Object.values(item)) {
      if (child !== null && typeof child === 'object') {
        pending.push([child, depth + 1]);
      }
    }
  }
  next();
}

/** Preserve the exact received bytes for signed payment webhooks. */
export function registerRequestBodyParsers(app: INestApplication): void {
  const captureRawBody = (
    req: IncomingMessage & { rawBody?: Buffer },
    _res: ServerResponse,
    buffer: Buffer,
  ) => {
    req.rawBody = buffer;
  };
  app.use('/auth', json({ verify: captureRawBody, limit: '16kb' }));
  app.use(
    '/auth',
    urlencoded({
      verify: captureRawBody,
      extended: false,
      limit: '16kb',
      parameterLimit: 32,
    }),
  );
  app.use(json({ verify: captureRawBody }));
  app.use(urlencoded({ verify: captureRawBody, extended: true }));
  app.use(limitBodyDepth);
}
