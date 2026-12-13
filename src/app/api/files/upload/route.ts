import { NextResponse } from "next/server";
import { handleUpload, type HandleUploadBody } from "@vercel/blob/client";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { checkRateLimit } from "@/lib/rate-limit";
import {
  ALLOWED_EXTENSION_MIME_MAP,
  ALLOWED_MIME_TYPES,
  isBlobStorageConfigured,
  MAX_BLOB_UPLOAD_BYTES,
} from "@/lib/file-storage";

export const dynamic = "force-dynamic";

const ALLOWED_FILE_CATEGORIES = new Set(["SLIDES", "EXERCISES", "EXAMS"]);
const UPLOAD_RATE_LIMIT_MAX = 150;
const UPLOAD_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

export async function POST(request: Request): Promise<NextResponse> {
  if (!isBlobStorageConfigured()) {
    return NextResponse.json(
      { error: "BLOB_NOT_CONFIGURED" },
      { status: 503 }
    );
  }

  try {
    const body = (await request.json()) as HandleUploadBody;

    const jsonResponse = await handleUpload({
      body,
      request,
      onBeforeGenerateToken: async (pathname, clientPayload) => {
        const session = await getServerSession(authOptions);
        if (!session?.user?.id) {
          throw new Error("Nicht autorisiert. Bitte melde dich an.");
        }

        const userId = session.user.id;
        const role = session.user.role || "USER";

        const rateLimit = checkRateLimit(
          `upload:${userId}`,
          UPLOAD_RATE_LIMIT_MAX,
          UPLOAD_RATE_LIMIT_WINDOW_MS
        );
        if (!rateLimit.allowed) {
          throw new Error(
            `Zu viele Uploads in kurzer Zeit. Bitte warte ${rateLimit.retryAfterSeconds} Sekunden.`
          );
        }

        let parsed: { subjectId?: unknown; type?: unknown } = {};
        if (clientPayload) {
          try {
            parsed = JSON.parse(clientPayload);
          } catch {
            throw new Error("Ungültige Upload-Metadaten.");
          }
        }

        const subjectId = typeof parsed.subjectId === "string" ? parsed.subjectId.trim() : "";
        const type = typeof parsed.type === "string" ? parsed.type : "";

        if (!subjectId || !ALLOWED_FILE_CATEGORIES.has(type)) {
          throw new Error("Fehlende oder ungültige Fach-/Kategorie-Angaben.");
        }

        const expectedPrefix = `subjects/${subjectId}/`;
        if (!pathname.startsWith(expectedPrefix) || pathname.includes("..")) {
          throw new Error("Ungültiger Zielpfad für den Upload.");
        }

        const lowerPath = pathname.toLowerCase();
        const hasAllowedExt = Object.keys(ALLOWED_EXTENSION_MIME_MAP).some((ext) =>
          lowerPath.endsWith(ext)
        );
        if (!hasAllowedExt) {
          throw new Error(
            "Nicht unterstützter Dateityp. Erlaubt sind nur PDF-, TXT- und MD-Dateien."
          );
        }

        const subject = await prisma.subject.findFirst({
          where:
            role === "ADMIN"
              ? { id: subjectId, OR: [{ userId }, { userId: null }] }
              : { id: subjectId, userId },
          select: { id: true },
        });

        if (!subject) {
          throw new Error("Fach nicht gefunden oder nicht autorisiert.");
        }

        return {
          allowedContentTypes: Array.from(ALLOWED_MIME_TYPES),
          maximumSizeInBytes: MAX_BLOB_UPLOAD_BYTES,
          addRandomSuffix: true,
          tokenPayload: JSON.stringify({ userId, subjectId: subject.id, type }),
        };
      },
      onUploadCompleted: async () => {
        // DB registration is performed synchronously via registerUploadedBlobFile
      },
    });

    return NextResponse.json(jsonResponse);
  } catch (error) {
    console.error("Error handling Vercel Blob upload:", error);
    const message =
      error instanceof Error ? error.message : "Fehler beim Vorbereiten des Uploads";
    const status = message.includes("Nicht autorisiert") ? 401 : 400;
    return NextResponse.json({ error: message }, { status });
  }
}
