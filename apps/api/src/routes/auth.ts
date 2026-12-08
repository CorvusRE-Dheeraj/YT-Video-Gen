import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { StudioError } from '@studio/shared';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { endSession, requireAuth, startSession } from '../http/auth.js';
import { parse } from '../http/util.js';
import { hashPassword, passwordPolicyError, verifyPassword } from '../security/password.js';
import { audit } from '../services/audit.js';
import { seedExampleContent } from '../services/examples.js';

const credentialsSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(256),
});

const registerSchema = credentialsSchema.extend({ name: z.string().trim().min(1).max(100) });

// A fixed hash so failed logins for unknown users take as long as for known ones.
let dummyHash: Promise<string> | undefined;

export function authRouter(app: AppContext): Router {
  const r = Router();
  const limiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: app.env.NODE_ENV === 'test' ? 1000 : 20,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many attempts, try again later' } },
  });

  /**
   * Registration: the first account becomes ADMIN (bootstrap). Afterwards,
   * public registration is only possible when ALLOW_REGISTRATION=true and
   * never in production; admins add users from Settings instead.
   */
  r.post('/register', limiter, async (req, res) => {
    const body = parse(registerSchema, req.body);
    const count = await app.prisma.user.count();
    const bootstrap = count === 0;
    if (!bootstrap && (!app.env.ALLOW_REGISTRATION || app.env.NODE_ENV === 'production')) {
      throw new StudioError('permission', 'Registration is disabled. Ask an administrator to create your account.');
    }
    const policy = passwordPolicyError(body.password);
    if (policy) throw new StudioError('validation', policy);
    const user = await app.prisma.user.create({
      data: { email: body.email, name: body.name, passwordHash: await hashPassword(body.password), role: bootstrap ? 'ADMIN' : 'VIEWER' },
    });
    await audit(app, {
      userId: user.id,
      action: 'auth.register',
      resourceType: 'user',
      resourceId: user.id,
      ip: req.ip ?? null,
      metadata: { bootstrap },
    });
    if (bootstrap) await seedExampleContent(app.prisma, user.id, { timezone: app.env.DEFAULT_TIMEZONE });
    await startSession(app, req, res, user);
    res.status(201).json({ user: { id: user.id, email: user.email, name: user.name, role: user.role } });
  });

  r.post('/login', limiter, async (req, res) => {
    const body = parse(credentialsSchema, req.body);
    const user = await app.prisma.user.findUnique({ where: { email: body.email } });
    dummyHash ??= hashPassword('timing-equaliser-password-0');
    const ok = user
      ? await verifyPassword(user.passwordHash, body.password)
      : (await verifyPassword(await dummyHash, body.password), false);
    if (!user || !ok) {
      await audit(app, { action: 'auth.login_failed', resourceType: 'user', ip: req.ip ?? null, metadata: { email: body.email } });
      throw new StudioError('auth', 'Invalid email or password', { code: 'INVALID_CREDENTIALS' });
    }
    await startSession(app, req, res, user);
    await audit(app, { userId: user.id, action: 'auth.login', resourceType: 'user', resourceId: user.id, ip: req.ip ?? null });
    res.json({ user: { id: user.id, email: user.email, name: user.name, role: user.role } });
  });

  r.post('/logout', async (req, res) => {
    if (req.user) await audit(app, { userId: req.user.id, action: 'auth.logout', resourceType: 'user', resourceId: req.user.id });
    await endSession(app, req, res);
    res.status(204).end();
  });

  r.get('/me', requireAuth, (req, res) => {
    const u = req.user!;
    res.json({ user: { id: u.id, email: u.email, name: u.name, role: u.role } });
  });

  /** Lets the login page know whether to show the first-admin setup form. */
  r.get('/bootstrap', async (_req, res) => {
    res.json({ needsSetup: (await app.prisma.user.count()) === 0 });
  });

  return r;
}
