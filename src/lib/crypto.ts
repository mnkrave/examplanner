import crypto from "crypto";

const ENCRYPTION_PREFIX = "enc:v1:";
const IV_LENGTH = 12;

function getEncryptionKey(): Buffer {
  const secret = process.env.API_KEY_ENCRYPTION_SECRET || process.env.NEXTAUTH_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "API_KEY_ENCRYPTION_SECRET oder NEXTAUTH_SECRET muss in Produktion gesetzt sein."
      );
    }
    console.warn(
      "[Security] Weder API_KEY_ENCRYPTION_SECRET noch NEXTAUTH_SECRET gesetzt – verwende Entwicklungs-Fallback."
    );
    return crypto.createHash("sha256").update("dev-only-examplanner-secret").digest();
  }
  return crypto.createHash("sha256").update(secret).digest();
}

/**
 * Encrypts a sensitive string using AES-256-GCM.
 */
export function encryptSecret(plaintext: string): string {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);

  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${ENCRYPTION_PREFIX}${iv.toString("base64")}:${authTag.toString("base64")}:${encrypted.toString("base64")}`;
}

/**
 * Decrypts an AES-256-GCM encrypted secret.
 * Remains backwards-compatible with legacy unencrypted values stored before encryption was enabled.
 */
export function decryptSecret(stored: string): string {
  if (!stored.startsWith(ENCRYPTION_PREFIX)) {
    return stored;
  }

  const payload = stored.slice(ENCRYPTION_PREFIX.length);
  const parts = payload.split(":");
  if (parts.length !== 3) {
    throw new Error("Ungültiges verschlüsseltes Schlüsselformat.");
  }

  const [ivB64, tagB64, dataB64] = parts;
  const key = getEncryptionKey();
  const iv = Buffer.from(ivB64, "base64");
  const authTag = Buffer.from(tagB64, "base64");
  const encrypted = Buffer.from(dataB64, "base64");

  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString("utf8");
}

/**
 * Returns a masked preview (e.g. "AIza••••••1234") without exposing the secret.
 */
export function maskSecret(plaintext: string): string {
  const trimmed = plaintext.trim();
  if (trimmed.length <= 8) {
    return "••••••••";
  }
  return `${trimmed.slice(0, 4)}••••••${trimmed.slice(-4)}`;
}
