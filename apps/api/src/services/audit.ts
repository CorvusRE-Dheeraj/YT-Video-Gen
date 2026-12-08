import { redact } from '@studio/shared';
import type { AppContext } from '../context.js';
import { logger } from '../lib/logger.js';
import { json } from '../lib/prisma.js';

export interface AuditEntry {
  userId?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  metadata?: Record<string, unknown>;
  ip?: string | null;
}

/** Append-only audit trail. Metadata is redacted; failures never break the request. */
export async function audit(ctx: AppContext, entry: AuditEntry): Promise<void> {
  try {
    await ctx.prisma.auditLog.create({
      data: {
        userId: entry.userId ?? null,
        action: entry.action,
        resourceType: entry.resourceType,
        resourceId: entry.resourceId ?? null,
        ip: entry.ip ?? null,
        ...(entry.metadata ? { metadata: json(redact(entry.metadata)) } : {}),
      },
    });
  } catch (err) {
    logger.warn({ err, action: entry.action }, 'audit log write failed');
  }
}
