import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const nonceBytes = 12;
const tagBytes = 16;

/** Encrypts `payload` for one `purpose`. It opens only with the same key and purpose. */
export function seal(key: Buffer, purpose: string, payload: object): string {
  const nonce = randomBytes(nonceBytes);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(purpose));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
  return Buffer.concat([nonce, encrypted, cipher.getAuthTag()]).toString("base64url");
}

/** Throws when `sealed` was altered, or sealed with another key or for another purpose. */
export function unseal(key: Buffer, purpose: string, sealed: string): unknown {
  const packed = Buffer.from(sealed, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, packed.subarray(0, nonceBytes));
  decipher.setAAD(Buffer.from(purpose));
  decipher.setAuthTag(packed.subarray(packed.length - tagBytes));
  const encrypted = packed.subarray(nonceBytes, packed.length - tagBytes);
  return JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8"));
}
