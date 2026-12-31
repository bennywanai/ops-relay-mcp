import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';

/** 用 MASTER_KEY 派生的密钥对凭据做 AES-256-GCM 加密后再落库。 */
export class Vault {
  private readonly key: Buffer;

  constructor(masterKey: string) {
    this.key = scryptSync(masterKey, 'ops-relay-mcp/v1', 32);
  }

  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return 'v1:' + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
  }

  decrypt(blob: string): string {
    if (!blob.startsWith('v1:')) throw new Error('无法识别的密文格式');
    const raw = Buffer.from(blob.slice(3), 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    try {
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    } catch {
      throw new Error('解密失败：MASTER_KEY 与加密时使用的不一致');
    }
  }
}

export function newToken(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString('base64url')}`;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
