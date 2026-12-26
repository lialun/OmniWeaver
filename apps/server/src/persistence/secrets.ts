import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export function parseSecretKeyBuffer(secretKey: string): Buffer {
  const trimmed = secretKey.trim();
  const hex = /^[a-f0-9]{64}$/i.test(trimmed)
    ? Buffer.from(trimmed, 'hex')
    : undefined;
  if (hex?.length === 32) return hex;
  const base64 = /^[A-Za-z0-9+/]{43}=?$/.test(trimmed)
    ? Buffer.from(trimmed, 'base64')
    : undefined;
  if (base64?.length === 32) return base64;
  throw new Error('SECRETS_KEY must be a 32-byte hex or base64 value');
}

export async function resolveOrCreateSecretKey(options: {
  secretKey?: string;
  seedFromToken?: string;
  keyFilePath?: string;
}): Promise<string> {
  if (options.secretKey?.trim()) {
    parseSecretKeyBuffer(options.secretKey);
    return options.secretKey.trim();
  }
  const filePath = options.keyFilePath ?? join(process.cwd(), 'data', 'files', '.secret_key');
  const existing = await readFile(filePath, 'utf8').catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  });
  if (existing?.trim()) {
    parseSecretKeyBuffer(existing);
    return existing.trim();
  }
  const generated = options.seedFromToken?.trim()
    ? createHash('sha256')
        .update(`omniweaver-secrets:${options.seedFromToken.trim()}`)
        .digest('hex')
    : randomBytes(32).toString('hex');
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  await writeFile(tmpPath, `${generated}\n`, { mode: 0o600 });
  await chmod(tmpPath, 0o600).catch(() => {});
  await rename(tmpPath, filePath);
  return generated;
}

function encrypt(key: Buffer, value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(value, 'utf8'),
    cipher.final(),
  ]);
  return [
    'v1',
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    encrypted.toString('base64url'),
  ].join('.');
}

function decrypt(key: Buffer, value: string): string | undefined {
  const [version, iv, tag, encrypted] = value.split('.');
  if (version !== 'v1' || !iv || !tag || encrypted === undefined) {
    return undefined;
  }
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(iv, 'base64url'),
    );
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(encrypted, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return undefined;
  }
}

export interface SecretBox {
  encrypt(value: string): string;
  decrypt(value: string): string | undefined;
}

export function createSecretBox(secretKey: string): SecretBox {
  const key = parseSecretKeyBuffer(secretKey);
  return {
    encrypt: (value) => encrypt(key, value),
    decrypt: (value) => decrypt(key, value),
  };
}
