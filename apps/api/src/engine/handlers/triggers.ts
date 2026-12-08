import { success, type NodeHandler } from '../types.js';

/** All triggers emit the same shape: { trigger: { type, firedAt, variables } }. */
export const triggerHandler: NodeHandler = async (ctx) => {
  const cfgVars = (ctx.config.inputVariables as Record<string, string> | undefined) ?? {};
  const runVars = (ctx.trigger.input.variables as Record<string, unknown> | undefined) ?? {};
  const variables: Record<string, string> = { ...cfgVars };
  for (const [k, v] of Object.entries(runVars)) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) variables[k] = String(v).slice(0, 2000);
  const exec = await ctx.app.prisma.execution.findUnique({ where: { id: ctx.executionId }, select: { scheduledAt: true } });
  await ctx.log('info', `Triggered by ${ctx.trigger.type.toLowerCase()}`);
  return success({
    trigger: {
      type: ctx.trigger.type,
      nodeType: ctx.nodeType,
      firedAt: new Date().toISOString(),
      scheduledAt: exec?.scheduledAt?.toISOString() ?? null,
      variables,
      ...(ctx.trigger.input.webhook ? { webhook: ctx.trigger.input.webhook } : {}),
    },
  });
};
