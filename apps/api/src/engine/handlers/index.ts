import { NODE_DEFINITIONS } from '@studio/node-registry';
import type { NodeHandler } from '../types.js';
import { geminiHandler, promptHandler } from './ai.js';
import { musicHandler, subtitlesHandler, voiceoverHandler } from './audio.js';
import { conditionHandler, delayHandler, httpRequestHandler, notificationHandler, setVariablesHandler } from './logic.js';
import { approvalHandler, publishedHandler, youtubeHandler } from './publish.js';
import { renderHandler, thumbnailHandler } from './render.js';
import { triggerHandler } from './triggers.js';
import { videoGenerationHandler } from './video.js';

/**
 * Backend execution handlers keyed by node type. Only types present here AND
 * in the shared registry can execute — there is no way to run arbitrary code
 * from a workflow definition.
 */
export const NODE_HANDLERS: Record<string, NodeHandler> = {
  'trigger.schedule': triggerHandler,
  'trigger.manual': triggerHandler,
  'trigger.webhook': triggerHandler,
  'input.prompt': promptHandler,
  'ai.gemini': geminiHandler,
  'video.generate': videoGenerationHandler,
  'audio.voiceover': voiceoverHandler,
  'video.subtitles': subtitlesHandler,
  'audio.music': musicHandler,
  'video.render': renderHandler,
  'video.thumbnail': thumbnailHandler,
  'logic.approval': approvalHandler,
  'publish.youtube': youtubeHandler,
  'output.published': publishedHandler,
  'logic.condition': conditionHandler,
  'logic.delay': delayHandler,
  'util.set': setVariablesHandler,
  'util.http': httpRequestHandler,
  'util.notification': notificationHandler,
};

/** Fail fast at startup if the registry and handlers drift apart. */
export function assertHandlersComplete(): void {
  const missing = NODE_DEFINITIONS.filter((d) => !NODE_HANDLERS[d.type]).map((d) => d.type);
  if (missing.length) throw new Error(`Missing node handlers for: ${missing.join(', ')}`);
}
