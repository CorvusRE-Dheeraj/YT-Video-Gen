import type { Request, Response } from 'express';
import { StudioError } from '@studio/shared';
import type { AppContext } from '../context.js';

/**
 * Stream a stored object to an authenticated client with HTTP Range support
 * (needed for video seeking). For S3 storage a short-lived signed URL is used
 * instead of proxying the bytes. Media is never served from a public URL.
 */
export async function streamObject(
  app: AppContext,
  req: Request,
  res: Response,
  key: string,
  opts: { contentType: string; downloadName?: string },
): Promise<void> {
  if (app.storage.signedUrl && !opts.downloadName) {
    res.redirect(302, await app.storage.signedUrl(key, 300));
    return;
  }
  const info = await app.storage.stat(key);
  if (!info) throw new StudioError('not_found', 'File not found in storage');
  const size = info.size;
  res.setHeader('Content-Type', opts.contentType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (opts.downloadName) {
    const safe = opts.downloadName.replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 120);
    res.setHeader('Content-Disposition', `attachment; filename="${safe}"`);
  }
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!m) {
      res.status(416).setHeader('Content-Range', `bytes */${size}`).end();
      return;
    }
    let start = m[1] ? Number(m[1]) : NaN;
    let end = m[2] ? Number(m[2]) : NaN;
    if (Number.isNaN(start)) {
      start = Math.max(0, size - end);
      end = size - 1;
    } else if (Number.isNaN(end) || end >= size) end = size - 1;
    if (start > end || start >= size) {
      res.status(416).setHeader('Content-Range', `bytes */${size}`).end();
      return;
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    res.setHeader('Content-Length', String(end - start + 1));
    (await app.storage.getStream(key, { start, end })).pipe(res);
    return;
  }
  res.setHeader('Content-Length', String(size));
  (await app.storage.getStream(key)).pipe(res);
}

/** Identify uploads by magic bytes rather than trusting the client's MIME type. */
export function sniffMime(buf: Buffer): { mime: string; kind: 'AUDIO' | 'IMAGE'; ext: string } | null {
  const hex = buf.subarray(0, 12).toString('hex');
  if (hex.startsWith('89504e470d0a1a0a')) return { mime: 'image/png', kind: 'IMAGE', ext: 'png' };
  if (hex.startsWith('ffd8ff')) return { mime: 'image/jpeg', kind: 'IMAGE', ext: 'jpg' };
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP')
    return { mime: 'image/webp', kind: 'IMAGE', ext: 'webp' };
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WAVE')
    return { mime: 'audio/wav', kind: 'AUDIO', ext: 'wav' };
  if (buf.subarray(0, 3).toString('ascii') === 'ID3' || (buf[0] === 0xff && ((buf[1] ?? 0) & 0xe0) === 0xe0))
    return { mime: 'audio/mpeg', kind: 'AUDIO', ext: 'mp3' };
  if (buf.subarray(0, 4).toString('ascii') === 'OggS') return { mime: 'audio/ogg', kind: 'AUDIO', ext: 'ogg' };
  if (buf.subarray(0, 4).toString('ascii') === 'fLaC') return { mime: 'audio/flac', kind: 'AUDIO', ext: 'flac' };
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp' && /M4A/.test(buf.subarray(8, 12).toString('ascii')))
    return { mime: 'audio/mp4', kind: 'AUDIO', ext: 'm4a' };
  return null;
}
