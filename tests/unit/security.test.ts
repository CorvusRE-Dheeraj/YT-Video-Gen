import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Encryptor, parseKey, safeEqual, sha256 } from '../../apps/api/src/security/crypto';
import { isPrivateAddress, assertPublicUrl } from '../../apps/api/src/security/ssrf';
import { hashPassword, passwordPolicyError, verifyPassword } from '../../apps/api/src/security/password';

describe('AES-256-GCM encryption', () => {
  const key = randomBytes(32).toString('base64');
  const enc = new Encryptor(key);

  it('round-trips and uses a fresh IV each time', () => {
    const a = enc.encrypt('AIzaSecretValue', 'cred:1');
    const b = enc.encrypt('AIzaSecretValue', 'cred:1');
    expect(a).not.toBe(b);
    expect(a).not.toContain('AIzaSecretValue');
    expect(enc.decrypt(a, 'cred:1')).toBe('AIzaSecretValue');
    expect(enc.decryptJson(enc.encryptJson({ x: 1 }))).toEqual({ x: 1 });
  });

  it('rejects tampered ciphertext, wrong AAD and wrong keys', () => {
    const c = enc.encrypt('secret', 'cred:1');
    const parts = c.split(':');
    const ct = Buffer.from(parts[3]!, 'base64');
    ct[0] = ct[0]! ^ 0xff;
    expect(() => enc.decrypt([parts[0], parts[1], parts[2], ct.toString('base64')].join(':'), 'cred:1')).toThrow();
    expect(() => enc.decrypt(c, 'cred:2')).toThrow();
    expect(() => new Encryptor(randomBytes(32).toString('hex')).decrypt(c, 'cred:1')).toThrow();
  });

  it('requires a 32-byte key', () => {
    expect(() => parseKey(randomBytes(16).toString('base64'))).toThrow(/32 bytes/);
    expect(parseKey(randomBytes(32).toString('hex'))).toHaveLength(32);
  });

  it('provides constant-time comparison and hashing helpers', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(sha256('x')).toHaveLength(64);
  });
});

describe('passwords', () => {
  it('hashes with argon2 and verifies', async () => {
    const hash = await hashPassword('Correct-Horse-Battery-9');
    expect(hash).toMatch(/^\$argon2id\$/);
    expect(await verifyPassword(hash, 'Correct-Horse-Battery-9')).toBe(true);
    expect(await verifyPassword(hash, 'wrong')).toBe(false);
  });

  it('enforces a password policy', () => {
    expect(passwordPolicyError('short')).not.toBeNull();
    expect(passwordPolicyError('Correct-Horse-Battery-9')).toBeNull();
  });
});

describe('SSRF protection', () => {
  it('classifies private addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.1', '172.16.5.5', '169.254.169.254', '::1', 'fc00::1', '0.0.0.0']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ['8.8.8.8', '142.250.0.1']) expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it('rejects private, non-https and credentialed URLs without fetching', async () => {
    await expect(assertPublicUrl('https://127.0.0.1/x')).rejects.toThrow();
    await expect(assertPublicUrl('https://169.254.169.254/latest/meta-data')).rejects.toThrow();
    await expect(assertPublicUrl('http://8.8.8.8/')).rejects.toThrow();
    await expect(assertPublicUrl('file:///etc/passwd')).rejects.toThrow();
  });
});
