import { Router } from 'express';
import { StudioError } from '@studio/shared';
import { revokeToken } from '@studio/provider-adapters';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { readOrWrite } from '../http/auth.js';
import { param, parse, user } from '../http/util.js';
import { audit } from '../services/audit.js';
import {
  MANUAL_PROVIDERS,
  createCredential,
  decryptCredential,
  loadOwnedCredential,
  testCredential,
  toPublicCredential,
  updateCredential,
} from '../services/credentials.js';

const createSchema = z.object({
  name: z.string().trim().min(1).max(80),
  provider: z.enum(MANUAL_PROVIDERS),
  data: z.record(z.string(), z.string().max(4000)),
});

const updateSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  data: z.record(z.string(), z.string().max(4000)).optional(),
});

/** Credentials are strictly owner-scoped; secrets never leave the server. */
export function credentialsRouter(app: AppContext): Router {
  const r = Router();
  r.use(readOrWrite);

  r.get('/', async (req, res) => {
    const q = parse(z.object({ provider: z.string().max(40).optional() }), req.query);
    const items = await app.prisma.credential.findMany({
      where: { ownerId: user(req).id, ...(q.provider ? { provider: { in: q.provider.split(',') } } : {}) },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ items: items.map(toPublicCredential) });
  });

  r.post('/', async (req, res) => {
    const body = parse(createSchema, req.body);
    const u = user(req);
    const cred = await createCredential(app, u.id, body);
    await audit(app, {
      userId: u.id,
      action: 'credential.create',
      resourceType: 'credential',
      resourceId: cred.id,
      metadata: { provider: body.provider },
    });
    res.status(201).json(toPublicCredential(cred));
  });

  r.put('/:id', async (req, res) => {
    const u = user(req);
    const cred = await loadOwnedCredential(app, param(req, 'id'), u.id);
    const body = parse(updateSchema, req.body);
    if (cred.provider === 'youtube' && body.data)
      throw new StudioError('validation', 'YouTube credentials are managed through OAuth — reconnect instead');
    const updated = await updateCredential(app, cred, {
      ...(body.name ? { name: body.name } : {}),
      ...(body.data ? { data: body.data } : {}),
    });
    await audit(app, {
      userId: u.id,
      action: 'credential.update',
      resourceType: 'credential',
      resourceId: cred.id,
      metadata: { secretChanged: Boolean(body.data) },
    });
    res.json(toPublicCredential(updated));
  });

  r.delete('/:id', async (req, res) => {
    const u = user(req);
    const cred = await loadOwnedCredential(app, param(req, 'id'), u.id);
    if (cred.provider === 'youtube') {
      // Best effort: revoke the refresh token at Google as well.
      try {
        const data = decryptCredential<'youtube'>(app, cred);
        await revokeToken(data.refreshToken);
      } catch {
        /* token may already be invalid */
      }
    }
    await app.prisma.credential.delete({ where: { id: cred.id } });
    await audit(app, {
      userId: u.id,
      action: 'credential.delete',
      resourceType: 'credential',
      resourceId: cred.id,
      metadata: { provider: cred.provider },
    });
    res.status(204).end();
  });

  r.post('/:id/test', async (req, res) => {
    const u = user(req);
    const cred = await loadOwnedCredential(app, param(req, 'id'), u.id);
    const result = await testCredential(app, cred);
    await audit(app, {
      userId: u.id,
      action: 'credential.test',
      resourceType: 'credential',
      resourceId: cred.id,
      metadata: { ok: result.ok },
    });
    res.json(result);
  });

  return r;
}
