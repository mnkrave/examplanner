import { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { isBlobReference, openStoredBlobStream } from "@/lib/file-storage";

export const dynamic = "force-dynamic";

const INLINE_SAFE_MIME_TYPES: Record<string, string> = {
  "application/pdf": "application/pdf",
  "text/plain": "text/plain; charset=utf-8",
  "text/markdown": "text/plain; charset=utf-8",
};

function buildContentDisposition(fileName: string, inline: boolean): string {
  const sanitized = fileName.replace(/[\r\n"\\]/g, "_").trim() || "dokument";
  const asciiFallback = sanitized.replace(/[^\x20-\x7e]/g, "_") || "dokument";
  const encoded = encodeURIComponent(sanitized);
  const disposition = inline ? "inline" : "attachment";
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return new Response("Nicht autorisiert", { status: 401 });
    }

    const { id } = await context.params;
    if (!id || id.length > 128) {
      return new Response("Datei nicht gefunden", { status: 404 });
    }

    const file = await prisma.file.findUnique({
      where: { id },
      select: {
        name: true,
        mimeType: true,
        base64: true,
        subject: {
          select: {
            userId: true,
          },
        },
      },
    });

    if (!file) {
      return new Response("Datei nicht gefunden", { status: 404 });
    }

    const isOwner = file.subject.userId === session.user.id;
    const isAdminAccessingLegacy =
      file.subject.userId === null && session.user.role === "ADMIN";

    if (!isOwner && !isAdminAccessingLegacy) {
      return new Response("Datei nicht gefunden", { status: 404 });
    }

    const safeInlineMime = INLINE_SAFE_MIME_TYPES[file.mimeType.toLowerCase()];
    const contentType = safeInlineMime || "application/octet-stream";
    const isInline = Boolean(safeInlineMime);

    const baseHeaders: Record<string, string> = {
      "Content-Type": contentType,
      "Content-Disposition": buildContentDisposition(file.name, isInline),
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'none'; object-src 'self'; frame-ancestors 'none'",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Cache-Control": "private, max-age=3600",
    };

    // Private Vercel Blob streaming (with ETag / 304 support)
    if (isBlobReference(file.base64)) {
      const ifNoneMatch = req.headers.get("if-none-match") || undefined;
      const blobResult = await openStoredBlobStream(file.base64, ifNoneMatch);

      if (!blobResult) {
        return new Response("Datei nicht gefunden", { status: 404 });
      }

      if (blobResult.statusCode === 304) {
        return new Response(null, {
          status: 304,
          headers: {
            "Cache-Control": "private, max-age=3600",
            ...(blobResult.blob.etag ? { ETag: blobResult.blob.etag } : {}),
          },
        });
      }

      return new Response(blobResult.stream, {
        status: 200,
        headers: {
          ...baseHeaders,
          "Content-Length": blobResult.blob.size.toString(),
          ...(blobResult.blob.etag ? { ETag: blobResult.blob.etag } : {}),
        },
      });
    }

    // Legacy base64 fallback for files stored directly in PostgreSQL
    const buffer = Buffer.from(file.base64, "base64");

    return new Response(buffer, {
      status: 200,
      headers: {
        ...baseHeaders,
        "Content-Length": buffer.length.toString(),
      },
    });
  } catch (error) {
    console.error("Error serving file:", error);
    return new Response("Interner Serverfehler", { status: 500 });
  }
}
