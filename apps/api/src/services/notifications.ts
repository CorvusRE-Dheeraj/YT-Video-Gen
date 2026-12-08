import type { LogLevel } from '@studio/shared';
import type { AppContext } from '../context.js';

export async function notify(
  ctx: AppContext,
  n: { userId?: string | null; level: LogLevel; title: string; message: string; link?: string },
): Promise<void> {
  const row = await ctx.prisma.notification.create({
    data: {
      userId: n.userId ?? null,
      level: n.level,
      title: n.title.slice(0, 200),
      message: n.message.slice(0, 2000),
      link: n.link ?? null,
    },
  });
  await ctx.events.publish({ type: 'notification', id: row.id, title: row.title, level: n.level, at: new Date().toISOString() });
}
