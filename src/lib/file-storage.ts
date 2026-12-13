import { del, get, head, put } from "@vercel/blob";

export const BLOB_REF_PREFIX = "blob:v1:";
export const MAX_BLOB_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB via Vercel Blob
export const MAX_SERVER_ACTION_UPLOAD_BYTES = 4 * 1024 * 1024; // Safe under Vercel's 4.5 MB limit

export const ALLOWED_EXTENSION_MIME_MAP: Record<string, string> = {
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
};

export const ALLOWED_MIME_TYPES = new Set(Object.values(ALLOWED_EXTENSION_MIME_MAP));

export function isBlobStorageConfigured(): boolean {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);
}

export function isBlobReference(stored: string): boolean {
  return stored.startsWith(BLOB_REF_PREFIX);
}

export function encodeBlobReference(pathname: string): string {
  return `${BLOB_REF_PREFIX}${pathname}`;
}

export function getBlobPathname(stored: string): string {
  return stored.slice(BLOB_REF_PREFIX.length);
}

export function sanitizeUploadedFileName(rawName: string): string {
  const cleaned = rawName
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/]+/g, " - ")
    .replace(/\.\.+/g, ".")
    .trim();

  if (!cleaned) {
    return "dokument";
  }

  return cleaned.length > 200 ? cleaned.slice(0, 200) : cleaned;
}

export function inferCanonicalMimeFromName(fileName: string, providedMime?: string): string | null {
  const lowerName = fileName.toLowerCase();
  const matchedExt = Object.keys(ALLOWED_EXTENSION_MIME_MAP).find((ext) => lowerName.endsWith(ext));
  if (matchedExt) {
    return ALLOWED_EXTENSION_MIME_MAP[matchedExt];
  }
  if (providedMime && ALLOWED_MIME_TYPES.has(providedMime.toLowerCase())) {
    return providedMime.toLowerCase();
  }
  return null;
}

export function hasValidPdfHeader(bytes: Uint8Array): boolean {
  if (bytes.length < 5) return false;
  return (
    bytes[0] === 0x25 && // %
    bytes[1] === 0x50 && // P
    bytes[2] === 0x44 && // D
    bytes[3] === 0x46 && // F
    bytes[4] === 0x2d    // -
  );
}

/**
 * Stores a server-side buffer in Private Vercel Blob if configured,
 * otherwise falls back to base64 for local/Docker setups without Blob.
 */
export async function storeFileBuffer(
  subjectId: string,
  fileName: string,
  mimeType: string,
  buffer: Buffer
): Promise<string> {
  if (isBlobStorageConfigured()) {
    const lower = fileName.toLowerCase();
    const ext = Object.keys(ALLOWED_EXTENSION_MIME_MAP).find((e) => lower.endsWith(e)) || ".pdf";
    const withoutExt = lower.endsWith(ext) ? fileName.slice(0, -ext.length) : fileName;
    const safeBase = withoutExt.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || "dokument";
    const pathname = `subjects/${subjectId}/${safeBase}${ext}`;
    const blob = await put(pathname, buffer, {
      access: "private",
      contentType: mimeType,
      addRandomSuffix: true,
    });
    return encodeBlobReference(blob.pathname);
  }
  return buffer.toString("base64");
}

/**
 * Reads a stored file (Private Vercel Blob or legacy base64) into a Buffer.
 */
export async function readStoredFileBuffer(stored: string): Promise<Buffer> {
  if (!isBlobReference(stored)) {
    return Buffer.from(stored, "base64");
  }

  const pathname = getBlobPathname(stored);
  const result = await get(pathname, { access: "private" });
  if (!result || result.statusCode !== 200 || !result.stream) {
    throw new Error("Datei im Blob-Speicher nicht gefunden.");
  }

  const reader = result.stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalLength = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      totalLength += value.byteLength;
    }
  }

  return Buffer.concat(chunks, totalLength);
}

/**
 * Reads only the first `maxBytes` of a private Vercel Blob (e.g. for magic-byte validation).
 */
export async function readBlobHeadBytes(pathname: string, maxBytes = 16): Promise<Uint8Array> {
  const result = await get(pathname, { access: "private" });
  if (!result || result.statusCode !== 200 || !result.stream) {
    throw new Error("Hochgeladene Datei wurde im Blob-Speicher nicht gefunden.");
  }

  const reader = result.stream.getReader();
  const chunks: Uint8Array[] = [];
  let collected = 0;

  try {
    while (collected < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const needed = Math.min(value.byteLength, maxBytes - collected);
        chunks.push(value.subarray(0, needed));
        collected += needed;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  return Buffer.concat(chunks, collected);
}

/**
 * Verifies a client-uploaded private blob exists and returns its metadata.
 */
export async function verifyPrivateBlob(pathname: string) {
  return head(pathname);
}

/**
 * Opens a streaming handle to a Private Vercel Blob (with optional ETag support).
 */
export async function openStoredBlobStream(stored: string, ifNoneMatch?: string) {
  const pathname = getBlobPathname(stored);
  return get(pathname, {
    access: "private",
    ...(ifNoneMatch ? { ifNoneMatch } : {}),
  });
}

/**
 * Deletes one or more stored files from Vercel Blob (ignores legacy base64 entries).
 */
export async function deleteStoredFiles(storedValues: string[]): Promise<void> {
  if (!isBlobStorageConfigured()) return;

  const blobPathnames = storedValues
    .filter((v) => isBlobReference(v))
    .map((v) => getBlobPathname(v));

  if (blobPathnames.length === 0) return;

  try {
    await del(blobPathnames);
  } catch (err) {
    console.error("Failed to delete blobs from Vercel Blob:", err);
  }
}
