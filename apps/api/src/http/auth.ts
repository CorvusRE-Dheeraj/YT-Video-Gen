import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { SignJWT, jwtVerify } from 'jose';
import { CSRF_HEADER, CSRF_HEADER_VALUE, type Role, StudioError } from '@studio/shared';
import { allowedOrigins, sessionCookieOptions } from '../config/env.js';
import type { AppContext } from '../context.js';

export const SESSION_COOKIE = 'studio_session';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  sessionId: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
      requestId: string;
    }
  }
}

function secretKey(app: AppContext): Uint8Array {
  return new TextEncoder().encode(app.env.AUTH_SECRET);
}

/** Create a DB-backed session and set it as an HTTP-only cookie (SameSite=Strict unless COOKIE_SAMESITE says otherwise). */
export async function startSession(app: AppContext, req: Request, res: Response, user: { id: string; role: Role }): Promise<void> {
  const ttlMs = app.env.SESSION_TTL_HOURS * 3600_000;
  const session = await app.prisma.session.create({
    data: {
      userId: user.id,
      expiresAt: new Date(Date.now() + ttlMs),
      userAgent: (req.get('user-agent') ?? '').slice(0, 300),
      ip: req.ip ?? null,
    },
  });
  const token = await new SignJWT({ sid: session.id, role: user.role })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime(Math.floor((Date.now() + ttlMs) / 1000))
    .setIssuer('ai-workflow-studio')
    .sign(secretKey(app));
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    ...sessionCookieOptions(app.env),
    path: '/',
    maxAge: ttlMs,
  });
}

export async function endSession(app: AppContext, req: Request, res: Response): Promise<void> {
  if (req.user) await app.prisma.session.updateMany({ where: { id: req.user.sessionId }, data: { revokedAt: new Date() } });
  res.clearCookie(SESSION_COOKIE, { path: '/', httpOnly: true, ...sessionCookieOptions(app.env) });
}

/** Populate req.user from the session cookie when valid; never throws. */
export function sessionMiddleware(app: AppContext): RequestHandler {
  return async (req, _res, next) => {
    const token = (req.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
    if (!token) return next();
    try {
      const { payload } = await jwtVerify(token, secretKey(app), { issuer: 'ai-workflow-studio', algorithms: ['HS256'] });
      const sid = typeof payload.sid === 'string' ? payload.sid : null;
      if (!sid || !payload.sub) return next();
      const session = await app.prisma.session.findUnique({ where: { id: sid }, include: { user: true } });
      if (!session || session.revokedAt || session.expiresAt < new Date() || session.userId !== payload.sub) return next();
      req.user = {
        id: session.user.id,
        email: session.user.email,
        name: session.user.name,
        role: session.user.role,
        sessionId: session.id,
      };
    } catch {
      /* invalid/expired token → anonymous */
    }
    next();
  };
}

export const requireAuth: RequestHandler = (req, _res, next) => {
  if (!req.user) return next(new StudioError('auth', 'Authentication required', { code: 'UNAUTHENTICATED' }));
  next();
};

const RANK: Record<Role, number> = { VIEWER: 0, EDITOR: 1, ADMIN: 2 };

/** Require at least the given role (VIEWER < EDITOR < ADMIN). */
export function requireRole(min: Role): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) return next(new StudioError('auth', 'Authentication required', { code: 'UNAUTHENTICATED' }));
    if (RANK[req.user.role] < RANK[min]) return next(new StudioError('permission', `Requires ${min.toLowerCase()} role`));
    next();
  };
}

/** Reads need VIEWER, writes need EDITOR — applied to most resource routers. */
export const readOrWrite: RequestHandler = (req, res, next) =>
  ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? requireRole('VIEWER')(req, res, next) : requireRole('EDITOR')(req, res, next);

/**
 * CSRF defence in depth (cookies are already SameSite=Strict): state-changing
 * requests must carry a custom header (cannot be set cross-site without CORS
 * approval) and, when present, an allowed Origin.
 */
export function csrfProtection(app: AppContext, exemptPrefixes: string[]): RequestHandler {
  const allowed = new Set([...allowedOrigins(app.env), new URL(app.env.API_URL).origin]);
  return (req: Request, _res: Response, next: NextFunction) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    if (exemptPrefixes.some((p) => req.path.startsWith(p))) return next();
    const origin = req.get('origin');
    if (origin && !allowed.has(origin)) return next(new StudioError('permission', 'Cross-origin request rejected', { code: 'CSRF' }));
    if (req.get(CSRF_HEADER) !== CSRF_HEADER_VALUE) return next(new StudioError('permission', 'Missing CSRF header', { code: 'CSRF' }));
    next();
  };
}
