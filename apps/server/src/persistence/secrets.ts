import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';

function keyFrom(secretKey: string | undefined, apiToken: string): Buffer {
  if (secretKey) {
    const hex = /^[a-f0-9]{64}$/i.test(secretKey)
      ? Buffer.from(secretKey, 'hex')
      : undefined;
    const base64 = /^[A-Za-z0-9+/]{43}=?$/.test(secretKey)
      ? Buffer.from(secretKey, 'base64')
      : undefined;
    if (hex?.length === 32) return hex;
    if (base64?.length === 32) return base64;
    throw new Error('SECRETS_KEY must be a 32-byte hex or base64 value');
  }
  return createHash('sha256').update(`omniweaver-secrets:${apiToken}`).digest();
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

export function createSecretBox(options: {
  apiToken: string;
  secretKey?: string;
}): SecretBox {
  const key = keyFrom(options.secretKey, options.apiToken);
  return {
    encrypt: (value) => encrypt(key, value),
    decrypt: (value) => decrypt(key, value),
  };
}
