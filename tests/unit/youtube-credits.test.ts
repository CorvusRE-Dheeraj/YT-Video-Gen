import { describe, expect, it, vi } from 'vitest';
import { defaultNodeConfig } from '@studio/node-registry';

// The uploader is replaced: this test only checks the metadata the YouTube node hands to it.
const upload = vi.fn(async () => ({
  videoId: 'demo_x',
  url: null,
  uploadStatus: 'UPLOADED',
  publicationStatus: 'PRIVATE',
  simulated: true,
}));
vi.mock('../../apps/api/src/services/youtube-upload', () => ({ uploadToYouTube: upload }));
vi.mock('../../apps/api/src/services/notifications', () => ({ notify: vi.fn() }));

const { youtubeHandler } = await import('../../apps/api/src/engine/handlers/publish');
const { MEDIA_CREDITS_HEADER } = await import('../../apps/api/src/engine/handlers/helpers');

const content = {
  title: 'Ocean waves',
  description: 'A short film about the ocean. #ocean',
  language: 'en',
  durationSeconds: 10,
  aspectRatio: '16:9',
  script: 'Waves.',
  scenes: [
    { sceneId: 1, durationSeconds: 10, narration: 'Waves.', visualPrompt: 'ocean waves', subtitleText: 'Waves.', transition: 'cut' },
  ],
  tags: ['ocean'],
  hashtags: ['#ocean'],
  thumbnailPrompt: 'ocean',
  callToAction: '',
};

function ctx(visuals: unknown) {
  return {
    config: { ...defaultNodeConfig('publish.youtube'), description: content.description },
    input: { content, video: { generatedVideoId: 'gv1', key: 'k', durationSeconds: 10, isDemo: false }, visuals },
    isDemo: true,
    executionId: 'e1',
    workDir: '.',
    app: {},
    log: vi.fn(async () => undefined),
    progress: vi.fn(async () => undefined),
  } as never;
}

describe('YouTube Upload node: licence credits', () => {
  it('adds Wikimedia credit lines (with modifications) to the uploaded description', async () => {
    const credit =
      '"Ocean" by Jane Doe, CC BY 4.0 (https://creativecommons.org/licenses/by/4.0), via Wikimedia Commons: https://commons.wikimedia.org/wiki/File:Ocean.webm — modified: trimmed, cropped and scaled to 1920x1080, audio removed';
    await youtubeHandler(ctx({ provider: 'wikimedia', descriptionCredits: [credit] }));
    const meta = (upload.mock.calls.at(-1) as unknown as [unknown, { metadata: { description: string; privacyStatus: string } }])[1]
      .metadata;
    expect(meta.description).toBe(`${content.description}\n\n${MEDIA_CREDITS_HEADER}\n• ${credit}`);
    expect(meta.privacyStatus).toBe('private');
  });

  it('leaves the description unchanged for providers without credits', async () => {
    await youtubeHandler(ctx({ provider: 'demo', isDemo: true }));
    const meta = (upload.mock.calls.at(-1) as unknown as [unknown, { metadata: { description: string } }])[1].metadata;
    expect(meta.description).toBe(content.description);
  });
});
