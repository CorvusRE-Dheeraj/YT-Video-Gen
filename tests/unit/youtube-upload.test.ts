import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { YouTubeClient } from '@studio/provider-adapters';

/**
 * YouTube resumable upload transport: cancellation, chunk timeouts and resuming. fetch is stubbed; nothing is
 * sent anywhere. The stub behaves like real fetch: a pending request rejects when its AbortSignal fires.
 */

const SESSION = 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=test-session';
const dir = mkdtempSync(path.join(tmpdir(), 'studio-yt-unit-'));
const file = path.join(dir, 'video.mp4');
const SIZE = 3 * 256 * 1024; // three 256 KiB chunks
writeFileSync(file, Buffer.alloc(SIZE, 7));

const client = () => new YouTubeClient(async () => 'test-access-token');

/** A request that never answers until it is aborted. */
function hangingFetch(calls: { url: string; init: RequestInit }[]) {
  return vi.fn((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Promise<Response>((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    });
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('YouTubeClient.uploadFile', () => {
  it('aborts the in-flight chunk request immediately when the execution is cancelled', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', hangingFetch(calls));
    const controller = new AbortController();
    const upload = client().uploadFile(SESSION, file, SIZE, 0, { chunkSize: 256 * 1024, signal: controller.signal });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const started = Date.now();
    controller.abort();
    await expect(upload).rejects.toMatchObject({ kind: 'cancelled' });
    expect(Date.now() - started).toBeLessThan(500);
    expect(calls).toHaveLength(1); // no further chunk is sent after cancelling
  });

  it('times out a chunk that never answers as a retryable timeout', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', hangingFetch(calls));
    await expect(client().uploadFile(SESSION, file, SIZE, 0, { chunkSize: 256 * 1024, chunkTimeoutMs: 150 })).rejects.toMatchObject({
      kind: 'timeout',
    });
    expect(calls).toHaveLength(1);
  });

  it('does not start when already cancelled', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const controller = new AbortController();
    controller.abort();
    await expect(client().uploadFile(SESSION, file, SIZE, 0, { chunkSize: 256 * 1024, signal: controller.signal })).rejects.toMatchObject({
      kind: 'cancelled',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('resumes from the byte the server reports and returns the created video', async () => {
    const ranges: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const range = new Headers(init.headers).get('content-range')!;
        ranges.push(range);
        const end = Number(/bytes \d+-(\d+)\//.exec(range)![1]);
        if (end + 1 < SIZE) return new Response(null, { status: 308, headers: { range: `bytes=0-${end}` } });
        return Response.json({ id: 'vid123', status: { privacyStatus: 'private' } });
      }),
    );
    const progress: number[] = [];
    const video = await client().uploadFile(SESSION, file, SIZE, 256 * 1024, {
      chunkSize: 256 * 1024,
      onProgress: (b) => progress.push(b),
    });
    expect(video.id).toBe('vid123');
    // Started at the resume offset, never re-sent the first chunk.
    expect(ranges).toEqual([`bytes 262144-524287/${SIZE}`, `bytes 524288-786431/${SIZE}`]);
    expect(progress.at(-1)).toBe(SIZE);
  });
});

describe('YouTubeClient session calls honour cancellation', () => {
  it('queryUploadStatus and initiateUpload are aborted by the signal', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', hangingFetch(calls));
    const a = new AbortController();
    const status = client().queryUploadStatus(SESSION, SIZE, a.signal);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    a.abort();
    await expect(status).rejects.toMatchObject({ kind: 'cancelled' });

    const b = new AbortController();
    const init = client().initiateUpload(
      {
        title: 't',
        description: '',
        tags: [],
        categoryId: '27',
        privacyStatus: 'private',
        publishAt: null,
        selfDeclaredMadeForKids: false,
        containsSyntheticMedia: true,
      },
      SIZE,
      'video/mp4',
      b.signal,
    );
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    b.abort();
    await expect(init).rejects.toMatchObject({ kind: 'cancelled' });
  });
});
