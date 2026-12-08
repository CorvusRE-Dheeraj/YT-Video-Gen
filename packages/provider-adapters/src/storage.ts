import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { StudioError } from '@studio/shared';

/**
 * Storage abstraction. Keys are relative, forward-slash paths such as
 * "executions/<id>/final.mp4". Keys are validated to prevent path traversal.
 */
export interface StorageObjectInfo {
  size: number;
  contentType?: string;
}

export interface StorageProvider {
  readonly name: 'local' | 's3';
  putFile(key: string, sourcePath: string, contentType: string): Promise<StorageObjectInfo>;
  putBuffer(key: string, data: Buffer, contentType: string): Promise<StorageObjectInfo>;
  /** Copy an object to a local file (needed for FFmpeg and uploads). */
  downloadToFile(key: string, destPath: string): Promise<void>;
  getStream(key: string, range?: { start: number; end: number }): Promise<Readable>;
  stat(key: string): Promise<StorageObjectInfo | null>;
  delete(key: string): Promise<void>;
  /** Short-lived signed URL when the backend supports it (S3); local storage is streamed through the API instead. */
  signedUrl?(key: string, expiresInSeconds: number): Promise<string>;
}

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,400}$/;

export function assertSafeKey(key: string): void {
  if (!KEY_RE.test(key) || key.includes('..') || key.includes('//') || key.endsWith('/')) {
    throw new StudioError('validation', `Invalid storage key "${key}"`);
  }
}

export class LocalStorageProvider implements StorageProvider {
  readonly name = 'local' as const;
  private readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  /** Resolve a key to an absolute path that is guaranteed to be inside the storage root. */
  resolve(key: string): string {
    assertSafeKey(key);
    const full = path.resolve(this.root, ...key.split('/'));
    if (!full.startsWith(this.root + path.sep)) throw new StudioError('validation', 'Storage key escapes storage root');
    return full;
  }

  async putFile(key: string, sourcePath: string): Promise<StorageObjectInfo> {
    const dest = this.resolve(key);
    await mkdir(path.dirname(dest), { recursive: true });
    await copyFile(sourcePath, dest);
    const s = await stat(dest);
    return { size: s.size };
  }

  async putBuffer(key: string, data: Buffer): Promise<StorageObjectInfo> {
    const dest = this.resolve(key);
    await mkdir(path.dirname(dest), { recursive: true });
    const { writeFile } = await import('node:fs/promises');
    await writeFile(dest, data);
    return { size: data.length };
  }

  async downloadToFile(key: string, destPath: string): Promise<void> {
    await mkdir(path.dirname(destPath), { recursive: true });
    await copyFile(this.resolve(key), destPath);
  }

  async getStream(key: string, range?: { start: number; end: number }): Promise<Readable> {
    return createReadStream(this.resolve(key), range ? { start: range.start, end: range.end } : {});
  }

  async stat(key: string): Promise<StorageObjectInfo | null> {
    try {
      const s = await stat(this.resolve(key));
      return { size: s.size };
    } catch {
      return null;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.resolve(key), { force: true });
  }
}

export interface S3Config {
  bucket: string;
  region: string;
  endpoint?: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle?: boolean;
}

/**
 * S3-compatible storage. Works with AWS S3, MinIO, Cloudflare R2 and Google
 * Cloud Storage through its S3 interoperability endpoint
 * (endpoint https://storage.googleapis.com with HMAC keys).
 */
export class S3StorageProvider implements StorageProvider {
  readonly name = 's3' as const;
  private readonly client: S3Client;

  constructor(private readonly cfg: S3Config) {
    this.client = new S3Client({
      region: cfg.region,
      ...(cfg.endpoint ? { endpoint: cfg.endpoint } : {}),
      forcePathStyle: cfg.forcePathStyle ?? Boolean(cfg.endpoint),
      credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    });
  }

  async putFile(key: string, sourcePath: string, contentType: string): Promise<StorageObjectInfo> {
    assertSafeKey(key);
    const s = await stat(sourcePath);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.cfg.bucket,
        Key: key,
        Body: createReadStream(sourcePath),
        ContentType: contentType,
        ContentLength: s.size,
      }),
    );
    return { size: s.size, contentType };
  }

  async putBuffer(key: string, data: Buffer, contentType: string): Promise<StorageObjectInfo> {
    assertSafeKey(key);
    await this.client.send(new PutObjectCommand({ Bucket: this.cfg.bucket, Key: key, Body: data, ContentType: contentType }));
    return { size: data.length, contentType };
  }

  async downloadToFile(key: string, destPath: string): Promise<void> {
    await mkdir(path.dirname(destPath), { recursive: true });
    const stream = await this.getStream(key);
    await pipeline(stream, createWriteStream(destPath));
  }

  async getStream(key: string, range?: { start: number; end: number }): Promise<Readable> {
    assertSafeKey(key);
    const out = await this.client.send(
      new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key, ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}) }),
    );
    if (!out.Body) throw new StudioError('not_found', `Object ${key} has no body`);
    return out.Body as Readable;
  }

  async stat(key: string): Promise<StorageObjectInfo | null> {
    assertSafeKey(key);
    try {
      const h = await this.client.send(new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
      return { size: Number(h.ContentLength ?? 0), ...(h.ContentType ? { contentType: h.ContentType } : {}) };
    } catch {
      return null;
    }
  }

  async delete(key: string): Promise<void> {
    assertSafeKey(key);
    await this.client.send(new DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
  }

  async signedUrl(key: string, expiresInSeconds: number): Promise<string> {
    assertSafeKey(key);
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }), { expiresIn: expiresInSeconds });
  }

  async test(): Promise<string> {
    const key = `healthchecks/${Date.now()}.txt`;
    await this.putBuffer(key, Buffer.from('ok'), 'text/plain');
    await this.delete(key);
    return `Connected to bucket ${this.cfg.bucket}.`;
  }
}
