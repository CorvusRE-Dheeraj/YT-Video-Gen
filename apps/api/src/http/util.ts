import type { Request, Response } from 'express';
import { type Paginated, type Role, StudioError } from '@studio/shared';
import type { z } from 'zod';

/** Parse with a Zod schema; failures become a 400 with field details. */
export function parse<T extends z.ZodTypeAny>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data);
  if (!r.success) {
    throw new StudioError('validation', 'Request validation failed', {
      code: 'VALIDATION_ERROR',
      details: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return r.data;
}

export function param(req: Request, name: string): string {
  const v = req.params[name];
  if (typeof v !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(v)) throw new StudioError('validation', `Invalid ${name}`);
  return v;
}

export function user(req: Request): { id: string; role: Role } {
  if (!req.user) throw new StudioError('auth', 'Authentication required');
  return req.user;
}

/** Admins see every resource; other roles only their own. */
export function ownerScope(req: Request): { ownerId?: string } {
  const u = user(req);
  return u.role === 'ADMIN' ? {} : { ownerId: u.id };
}

export function paginated<T>(items: T[], total: number, page: number, pageSize: number): Paginated<T> {
  return { items, total, page, pageSize };
}

/** Open a Server-Sent Events stream with heartbeats. Returns a send function and a close hook. */
export function openSse(req: Request, res: Response): { send: (event: unknown) => void; onClose: (fn: () => void) => void } {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 20_000);
  const closers: (() => void)[] = [() => clearInterval(heartbeat)];
  req.on('close', () => closers.forEach((c) => c()));
  return {
    send: (event) => res.write(`data: ${JSON.stringify(event)}\n\n`),
    onClose: (fn) => closers.push(fn),
  };
}
