"use server";

import { prisma } from "@/lib/db";
import { AiPipelineError, runMultiAgentAnalysis, ConsolidatedTopic } from "@/lib/agents";
import { revalidatePath } from "next/cache";
import { getServerSession } from "next-auth/next";
import { authOptions, getAdminEmail, normalizeEmail } from "@/lib/auth";
import { decryptSecret, encryptSecret, maskSecret } from "@/lib/crypto";
import { checkRateLimit } from "@/lib/rate-limit";
import {
  deleteStoredFiles,
  encodeBlobReference,
  hasValidPdfHeader,
  inferCanonicalMimeFromName,
  isBlobStorageConfigured,
  MAX_BLOB_UPLOAD_BYTES,
  readBlobHeadBytes,
  sanitizeUploadedFileName,
  storeFileBuffer,
  verifyPrivateBlob,
} from "@/lib/file-storage";

export interface SubjectListItem {
  id: string;
  name: string;
  filesCount: number;
  topicsCount: number;
  progress: number; // calculated readiness percentage
  createdAt: string;
}

export interface ApiKeyStatus {
  hasKey: boolean;
  maskedKey: string | null;
}

export interface WhitelistItem {
  email: string;
  isOwner: boolean;
}

class UserFacingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserFacingError";
  }
}

function toSafeError(error: unknown, fallbackMessage: string): Error {
  if (error instanceof UserFacingError || error instanceof AiPipelineError) {
    return new Error(error.message);
  }
  return new Error(fallbackMessage);
}

const ALLOWED_FILE_CATEGORIES = new Set(["SLIDES", "EXERCISES", "EXAMS"]);
const ALLOWED_TOPIC_STATUSES = new Set(["RED", "YELLOW", "GREEN"]);
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MB fallback when Blob is not configured
const DRIVE_FILE_ID_REGEX = /^[a-zA-Z0-9_-]{10,128}$/;
const SIMPLE_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const UPLOAD_RATE_LIMIT_MAX = 150;
const UPLOAD_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const ANALYZE_RATE_LIMIT_MAX = 5;
const ANALYZE_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes

// Helper to calculate progress percentage based on topic statuses
// Green = 100%, Yellow = 50%, Red = 0%
function calculateProgress(topics: { status: string }[]): number {
  if (topics.length === 0) return 0;
  let totalScore = 0;
  for (const topic of topics) {
    if (topic.status === "GREEN") totalScore += 1.0;
    else if (topic.status === "YELLOW") totalScore += 0.5;
  }
  return Math.round((totalScore / topics.length) * 100);
}

// Helper to get authenticated user ID and role or throw error
async function getRequiredAuth(): Promise<{ userId: string; role: string; accessToken?: string }> {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    throw new UserFacingError("Nicht autorisiert. Bitte melde dich an.");
  }
  return {
    userId: session.user.id,
    role: session.user.role || "USER",
    accessToken: session.accessToken,
  };
}

function getSubjectOwnershipWhere(subjectId: string, userId: string, role: string) {
  if (role === "ADMIN") {
    return {
      id: subjectId,
      OR: [{ userId }, { userId: null }],
    };
  }
  return {
    id: subjectId,
    userId,
  };
}

function resolveValidatedMimeType(fileName: string, buffer: Buffer, providedMime?: string): string {
  const canonicalMime = inferCanonicalMimeFromName(fileName, providedMime);

  if (!canonicalMime) {
    throw new UserFacingError(
      "Nicht unterstützter Dateityp. Erlaubt sind nur PDF-, TXT- und MD-Dateien."
    );
  }

  if (canonicalMime === "application/pdf" && !hasValidPdfHeader(buffer)) {
    throw new UserFacingError(`Die Datei "${fileName}" ist keine gültige PDF-Datei.`);
  }

  return canonicalMime;
}

/**
 * Update (or clear) the user's custom Gemini API Key (encrypted at rest)
 */
export async function updateGeminiApiKey(key: string) {
  try {
    const { userId } = await getRequiredAuth();
    const trimmed = typeof key === "string" ? key.trim() : "";

    if (trimmed.length > 512) {
      throw new UserFacingError("Der API-Schlüssel ist ungültig.");
    }

    const storedValue = trimmed ? encryptSecret(trimmed) : null;

    await prisma.user.update({
      where: { id: userId },
      data: { geminiApiKey: storedValue },
    });

    return {
      success: true,
      hasKey: Boolean(trimmed),
      maskedKey: trimmed ? maskSecret(trimmed) : null,
    };
  } catch (error) {
    console.error("Error updating Gemini API key:", error);
    throw toSafeError(error, "Fehler beim Speichern des API-Keys");
  }
}

/**
 * Fetch only the status and masked preview of the user's Gemini API Key (never plaintext)
 */
export async function getGeminiApiKey(): Promise<ApiKeyStatus> {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return { hasKey: false, maskedKey: null };
    }

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { geminiApiKey: true },
    });

    if (!user?.geminiApiKey) {
      return { hasKey: false, maskedKey: null };
    }

    try {
      const decrypted = decryptSecret(user.geminiApiKey);
      return {
        hasKey: Boolean(decrypted),
        maskedKey: decrypted ? maskSecret(decrypted) : null,
      };
    } catch (decryptErr) {
      console.error("Failed to decrypt stored Gemini API key:", decryptErr);
      return { hasKey: true, maskedKey: "••••••••" };
    }
  } catch (error) {
    console.error("Error reading Gemini API key status:", error);
    return { hasKey: false, maskedKey: null };
  }
}

/**
 * Fetch all subjects with file/topic counts and progress (strictly scoped to user)
 */
export async function getSubjects(): Promise<SubjectListItem[]> {
  try {
    const { userId, role } = await getRequiredAuth();

    // Automatically migrate any legacy unowned subjects to the Admin once
    if (role === "ADMIN") {
      await prisma.subject.updateMany({
        where: { userId: null },
        data: { userId },
      });
    }

    const subjects = await prisma.subject.findMany({
      where: { userId },
      include: {
        _count: {
          select: { files: true, topics: true },
        },
        topics: {
          select: { status: true },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    return subjects.map((sub) => ({
      id: sub.id,
      name: sub.name,
      filesCount: sub._count.files,
      topicsCount: sub._count.topics,
      progress: calculateProgress(sub.topics),
      createdAt: sub.createdAt.toISOString(),
    }));
  } catch (error) {
    console.error("Error fetching subjects:", error);
    throw toSafeError(error, "Fehler beim Laden der Fächer");
  }
}

/**
 * Create a new subject (scoped to user)
 */
export async function createSubject(name: string) {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!trimmed) {
    throw new Error("Name des Fachs darf nicht leer sein");
  }
  if (trimmed.length > 150) {
    throw new Error("Name des Fachs darf maximal 150 Zeichen lang sein");
  }
  try {
    const { userId } = await getRequiredAuth();
    const newSubject = await prisma.subject.create({
      data: {
        name: trimmed,
        userId,
      },
    });
    revalidatePath("/");
    return {
      id: newSubject.id,
      name: newSubject.name,
      createdAt: newSubject.createdAt.toISOString(),
      updatedAt: newSubject.updatedAt.toISOString(),
    };
  } catch (error) {
    console.error("Error creating subject:", error);
    throw toSafeError(error, "Fehler beim Erstellen des Fachs");
  }
}

/**
 * Delete a subject (strictly scoped to user)
 */
export async function deleteSubject(id: string) {
  try {
    const { userId, role } = await getRequiredAuth();

    const subject = await prisma.subject.findFirst({
      where: getSubjectOwnershipWhere(id, userId, role),
      include: {
        files: {
          select: { base64: true },
        },
      },
    });

    if (!subject) {
      throw new UserFacingError("Fach nicht gefunden oder nicht autorisiert");
    }

    await deleteStoredFiles(subject.files.map((f) => f.base64));

    await prisma.subject.delete({
      where: { id: subject.id },
    });
    revalidatePath("/");
    return { success: true };
  } catch (error) {
    console.error("Error deleting subject:", error);
    throw toSafeError(error, "Fehler beim Löschen des Fachs");
  }
}

/**
 * Fetch a single subject with files and topics (strictly scoped to user)
 */
export async function getSubjectDetail(id: string) {
  try {
    const { userId, role } = await getRequiredAuth();
    const subject = await prisma.subject.findFirst({
      where: getSubjectOwnershipWhere(id, userId, role),
      include: {
        files: {
          select: {
            id: true,
            name: true,
            type: true,
            mimeType: true,
            createdAt: true,
          },
          orderBy: { createdAt: "desc" },
        },
        topics: {
          orderBy: [{ status: "asc" }, { name: "asc" }],
        },
      },
    });

    if (!subject) return null;

    return {
      id: subject.id,
      name: subject.name,
      createdAt: subject.createdAt.toISOString(),
      updatedAt: subject.updatedAt.toISOString(),
      files: subject.files.map((f) => ({
        id: f.id,
        name: f.name,
        type: f.type,
        mimeType: f.mimeType,
        createdAt: f.createdAt.toISOString(),
      })),
      topics: subject.topics.map((t) => {
        let parsedSources = [];
        let parsedSubtopics = [];
        let parsedExercises = [];
        let parsedExams = [];
        try { parsedSources = JSON.parse(t.sources); } catch {}
        try { parsedSubtopics = JSON.parse(t.subtopics); } catch {}
        try { parsedExercises = JSON.parse(t.exercises); } catch {}
        try { parsedExams = JSON.parse(t.exams); } catch {}

        return {
          id: t.id,
          name: t.name,
          category: t.category,
          description: t.description,
          status: t.status,
          difficulty: t.difficulty,
          sources: parsedSources,
          subtopics: parsedSubtopics,
          exercises: parsedExercises,
          exams: parsedExams,
          createdAt: t.createdAt.toISOString(),
          updatedAt: t.updatedAt.toISOString(),
        };
      }),
      progress: calculateProgress(subject.topics),
    };
  } catch (error) {
    console.error("Error fetching subject details:", error);
    throw toSafeError(error, "Fehler beim Laden des Fachs");
  }
}

/**
 * Upload a file as base64 string (strictly scoped to user & validated server-side)
 */
export async function uploadFile(formData: FormData) {
  try {
    const { userId, role } = await getRequiredAuth();

    const rateLimit = checkRateLimit(
      `upload:${userId}`,
      UPLOAD_RATE_LIMIT_MAX,
      UPLOAD_RATE_LIMIT_WINDOW_MS
    );
    if (!rateLimit.allowed) {
      throw new UserFacingError(
        `Zu viele Uploads in kurzer Zeit. Bitte warte ${rateLimit.retryAfterSeconds} Sekunden.`
      );
    }

    const subjectId = formData.get("subjectId");
    const type = formData.get("type");
    const file = formData.get("file");
    const displayNameRaw = formData.get("displayName");

    if (
      typeof subjectId !== "string" ||
      !subjectId ||
      typeof type !== "string" ||
      !ALLOWED_FILE_CATEGORIES.has(type) ||
      !(file instanceof File)
    ) {
      throw new UserFacingError("Fehlende oder ungültige Upload-Daten");
    }

    if (file.size === 0) {
      throw new UserFacingError(`Die Datei "${file.name}" ist leer.`);
    }

    if (file.size > MAX_UPLOAD_BYTES) {
      throw new UserFacingError(`Die Datei "${file.name}" ist zu groß (maximal 15 MB).`);
    }

    // Verify ownership of the subject
    const subject = await prisma.subject.findFirst({
      where: getSubjectOwnershipWhere(subjectId, userId, role),
    });

    if (!subject) {
      throw new UserFacingError("Fach nicht gefunden oder nicht autorisiert");
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    if (buffer.length === 0 || buffer.length > MAX_UPLOAD_BYTES) {
      throw new UserFacingError(`Die Datei "${file.name}" überschreitet das Limit von 15 MB.`);
    }

    const rawName =
      typeof displayNameRaw === "string" && displayNameRaw.trim()
        ? displayNameRaw
        : file.name;
    const name = sanitizeUploadedFileName(rawName);
    const mimeType = resolveValidatedMimeType(name, buffer, file.type);
    const storedContent = await storeFileBuffer(subject.id, name, mimeType, buffer);

    const newFile = await prisma.file.create({
      data: {
        subjectId: subject.id,
        name,
        type,
        mimeType,
        base64: storedContent,
      },
    });

    revalidatePath(`/subjects/${subject.id}`);
    return {
      id: newFile.id,
      name: newFile.name,
      type: newFile.type,
      mimeType: newFile.mimeType,
      createdAt: newFile.createdAt.toISOString(),
    };
  } catch (error) {
    console.error("Error uploading file:", error);
    throw toSafeError(error, "Fehler beim Hochladen der Datei");
  }
}

/**
 * Register a file that was uploaded directly from the browser to Private Vercel Blob
 */
export async function registerUploadedBlobFile(params: {
  subjectId: string;
  type: "SLIDES" | "EXERCISES" | "EXAMS";
  displayName: string;
  blobPathname: string;
}) {
  try {
    if (!isBlobStorageConfigured()) {
      throw new UserFacingError("Vercel Blob ist nicht konfiguriert.");
    }

    const { userId, role } = await getRequiredAuth();
    const { subjectId, type, displayName, blobPathname } = params;

    if (
      !subjectId ||
      !ALLOWED_FILE_CATEGORIES.has(type) ||
      typeof blobPathname !== "string" ||
      !blobPathname
    ) {
      throw new UserFacingError("Fehlende oder ungültige Upload-Daten");
    }

    const subject = await prisma.subject.findFirst({
      where: getSubjectOwnershipWhere(subjectId, userId, role),
      select: { id: true },
    });

    if (!subject) {
      throw new UserFacingError("Fach nicht gefunden oder nicht autorisiert");
    }

    const expectedPrefix = `subjects/${subject.id}/`;
    if (!blobPathname.startsWith(expectedPrefix) || blobPathname.includes("..")) {
      throw new UserFacingError("Ungültiger Blob-Pfad.");
    }

    const metadata = await verifyPrivateBlob(blobPathname);
    if (!metadata || metadata.size <= 0 || metadata.size > MAX_BLOB_UPLOAD_BYTES) {
      await deleteStoredFiles([encodeBlobReference(blobPathname)]);
      throw new UserFacingError("Die hochgeladene Datei ist leer oder überschreitet das 50-MB-Limit.");
    }

    const safeName = sanitizeUploadedFileName(displayName);
    const canonicalMime = inferCanonicalMimeFromName(safeName, metadata.contentType);
    if (!canonicalMime) {
      await deleteStoredFiles([encodeBlobReference(blobPathname)]);
      throw new UserFacingError(
        "Nicht unterstützter Dateityp. Erlaubt sind nur PDF-, TXT- und MD-Dateien."
      );
    }

    if (canonicalMime === "application/pdf") {
      const headBytes = await readBlobHeadBytes(blobPathname, 8);
      if (!hasValidPdfHeader(headBytes)) {
        await deleteStoredFiles([encodeBlobReference(blobPathname)]);
        throw new UserFacingError(`Die Datei "${safeName}" ist keine gültige PDF-Datei.`);
      }
    }

    const newFile = await prisma.file.create({
      data: {
        subjectId: subject.id,
        name: safeName,
        type,
        mimeType: canonicalMime,
        base64: encodeBlobReference(blobPathname),
      },
    });

    revalidatePath(`/subjects/${subject.id}`);
    return {
      id: newFile.id,
      name: newFile.name,
      type: newFile.type,
      mimeType: newFile.mimeType,
      createdAt: newFile.createdAt.toISOString(),
    };
  } catch (error) {
    console.error("Error registering uploaded blob file:", error);
    throw toSafeError(error, "Fehler beim Speichern der hochgeladenen Datei");
  }
}

/**
 * Upload a file directly from Google Drive using user's access token
 */
export async function uploadFileFromDrive(
  subjectId: string,
  fileId: string,
  fileName: string,
  mimeType: string,
  type: "SLIDES" | "EXERCISES" | "EXAMS"
) {
  try {
    const { userId, role, accessToken } = await getRequiredAuth();

    const rateLimit = checkRateLimit(
      `upload:${userId}`,
      UPLOAD_RATE_LIMIT_MAX,
      UPLOAD_RATE_LIMIT_WINDOW_MS
    );
    if (!rateLimit.allowed) {
      throw new UserFacingError(
        `Zu viele Uploads in kurzer Zeit. Bitte warte ${rateLimit.retryAfterSeconds} Sekunden.`
      );
    }

    if (!ALLOWED_FILE_CATEGORIES.has(type)) {
      throw new UserFacingError("Ungültige Dateikategorie");
    }

    if (!DRIVE_FILE_ID_REGEX.test(fileId)) {
      throw new UserFacingError("Ungültige Google Drive Datei-ID");
    }

    // 1. Verify subject ownership
    const subject = await prisma.subject.findFirst({
      where: getSubjectOwnershipWhere(subjectId, userId, role),
    });

    if (!subject) {
      throw new UserFacingError("Fach nicht gefunden oder nicht autorisiert");
    }

    if (!accessToken) {
      throw new UserFacingError(
        "Kein Google Drive Zugriffstoken vorhanden. Bitte melde dich erneut mit Google an."
      );
    }

    // 2. Download file from Google Drive API
    const response = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      }
    );

    if (!response.ok) {
      const errText = await response.text();
      console.error("Google Drive download failed:", errText);
      throw new UserFacingError(
        "Download von Google Drive fehlgeschlagen. Bitte überprüfe die Berechtigungen."
      );
    }

    const maxDriveBytes = isBlobStorageConfigured()
      ? MAX_BLOB_UPLOAD_BYTES
      : MAX_UPLOAD_BYTES;
    const maxDriveLabel = isBlobStorageConfigured() ? "50 MB" : "15 MB";

    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader && Number(contentLengthHeader) > maxDriveBytes) {
      throw new UserFacingError(`Die Datei "${fileName}" ist zu groß (maximal ${maxDriveLabel}).`);
    }

    // 3. Read and validate buffer
    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength === 0) {
      throw new UserFacingError(`Die Datei "${fileName}" ist leer.`);
    }
    if (arrayBuffer.byteLength > maxDriveBytes) {
      throw new UserFacingError(`Die Datei "${fileName}" ist zu groß (maximal ${maxDriveLabel}).`);
    }

    const buffer = Buffer.from(arrayBuffer);
    const safeName = sanitizeUploadedFileName(fileName);
    const safeMimeType = resolveValidatedMimeType(safeName, buffer, mimeType);
    const storedContent = await storeFileBuffer(subject.id, safeName, safeMimeType, buffer);

    // 4. Store metadata (and blob reference) in database
    const newFile = await prisma.file.create({
      data: {
        subjectId: subject.id,
        name: safeName,
        type,
        mimeType: safeMimeType,
        base64: storedContent,
      },
    });

    revalidatePath(`/subjects/${subject.id}`);
    return {
      id: newFile.id,
      name: newFile.name,
      type: newFile.type,
      mimeType: newFile.mimeType,
      createdAt: newFile.createdAt.toISOString(),
    };
  } catch (error) {
    console.error("Error uploading file from Google Drive:", error);
    throw toSafeError(error, "Fehler beim Laden aus Google Drive");
  }
}

/**
 * Delete a file (strictly scoped to user and subjectId to prevent IDOR)
 */
export async function deleteFile(subjectId: string, fileId: string) {
  try {
    const { userId, role } = await getRequiredAuth();

    // Check subject ownership
    const subject = await prisma.subject.findFirst({
      where: getSubjectOwnershipWhere(subjectId, userId, role),
    });

    if (!subject) {
      throw new UserFacingError("Fach nicht gefunden oder nicht autorisiert");
    }

    // Fetch file scoped strictly to subjectId so we can also clean up Vercel Blob
    const existingFile = await prisma.file.findFirst({
      where: {
        id: fileId,
        subjectId: subject.id,
      },
      select: { id: true, base64: true },
    });

    if (!existingFile) {
      throw new UserFacingError("Datei nicht gefunden oder nicht autorisiert");
    }

    await deleteStoredFiles([existingFile.base64]);

    await prisma.file.delete({
      where: { id: existingFile.id },
    });

    revalidatePath(`/subjects/${subject.id}`);
    return { success: true };
  } catch (error) {
    console.error("Error deleting file:", error);
    throw toSafeError(error, "Fehler beim Löschen der Datei");
  }
}

/**
 * Toggle the status of a topic (strictly scoped to user and subjectId to prevent IDOR)
 */
export async function toggleTopicStatus(
  subjectId: string,
  topicId: string,
  status: "RED" | "YELLOW" | "GREEN"
) {
  try {
    const { userId, role } = await getRequiredAuth();

    if (!ALLOWED_TOPIC_STATUSES.has(status)) {
      throw new UserFacingError("Ungültiger Lernstatus");
    }

    // Check subject ownership
    const subject = await prisma.subject.findFirst({
      where: getSubjectOwnershipWhere(subjectId, userId, role),
    });

    if (!subject) {
      throw new UserFacingError("Fach nicht gefunden oder nicht autorisiert");
    }

    // Verify topic actually belongs to this subject
    const existingTopic = await prisma.topic.findFirst({
      where: {
        id: topicId,
        subjectId: subject.id,
      },
    });

    if (!existingTopic) {
      throw new UserFacingError("Thema nicht gefunden oder nicht autorisiert");
    }

    const updatedTopic = await prisma.topic.update({
      where: { id: existingTopic.id },
      data: { status },
    });

    revalidatePath(`/subjects/${subject.id}`);
    revalidatePath("/");
    return {
      id: updatedTopic.id,
      name: updatedTopic.name,
      category: updatedTopic.category,
      description: updatedTopic.description,
      status: updatedTopic.status,
      difficulty: updatedTopic.difficulty,
      sources: updatedTopic.sources,
      createdAt: updatedTopic.createdAt.toISOString(),
      updatedAt: updatedTopic.updatedAt.toISOString(),
    };
  } catch (error) {
    console.error("Error updating topic status:", error);
    throw toSafeError(error, "Fehler beim Aktualisieren des Status");
  }
}

/**
 * Run the Multi-Agent AI Analysis on the subject's uploaded files (rate-limited & user-scoped)
 */
export async function analyzeSubject(subjectId: string) {
  try {
    const { userId, role } = await getRequiredAuth();

    const rateLimit = checkRateLimit(
      `analyze:${userId}`,
      ANALYZE_RATE_LIMIT_MAX,
      ANALYZE_RATE_LIMIT_WINDOW_MS
    );
    if (!rateLimit.allowed) {
      return {
        success: false,
        error: `Zu viele KI-Analysen in kurzer Zeit. Bitte warte ${rateLimit.retryAfterSeconds} Sekunden.`,
      };
    }

    // 1. Fetch subject and check ownership
    const subject = await prisma.subject.findFirst({
      where: getSubjectOwnershipWhere(subjectId, userId, role),
      include: { files: true },
    });

    if (!subject) {
      throw new UserFacingError("Fach nicht gefunden oder nicht autorisiert");
    }

    if (subject.files.length === 0) {
      throw new UserFacingError("Bitte lade zuerst mindestens eine Datei hoch");
    }

    // Fetch and decrypt user's custom API key
    const dbUser = await prisma.user.findUnique({
      where: { id: userId },
      select: { geminiApiKey: true },
    });

    let resolvedApiKey: string | null = null;
    if (dbUser?.geminiApiKey) {
      resolvedApiKey = decryptSecret(dbUser.geminiApiKey);
    } else if (role === "ADMIN" || process.env.ALLOW_SHARED_GEMINI_KEY === "true") {
      resolvedApiKey = process.env.GEMINI_API_KEY || null;
    }

    if (!resolvedApiKey) {
      throw new UserFacingError(
        "Bitte hinterlege deinen eigenen Gemini API-Key in den Profileinstellungen, um die AI-Analyse auszuführen."
      );
    }

    // 2. Group files by type
    const slides = subject.files.filter((f) => f.type === "SLIDES");
    const exercises = subject.files.filter((f) => f.type === "EXERCISES");
    const exams = subject.files.filter((f) => f.type === "EXAMS");

    // 3. Run the AI pipeline
    const consolidatedTopics: ConsolidatedTopic[] = await runMultiAgentAnalysis(
      slides,
      exercises,
      exams,
      resolvedApiKey
    );

    // 4. Replace topics for this subject in a transaction
    await prisma.$transaction(async (tx) => {
      await tx.topic.deleteMany({
        where: { subjectId: subject.id },
      });

      if (consolidatedTopics.length > 0) {
        await tx.topic.createMany({
          data: consolidatedTopics.map((topic) => ({
            subjectId: subject.id,
            name: topic.name,
            category: topic.category,
            description: topic.description,
            status: "RED", // default new topics to RED
            difficulty: topic.difficulty,
            sources: JSON.stringify(topic.sources),
            subtopics: JSON.stringify(topic.subtopics),
            exercises: JSON.stringify(topic.exercises),
            exams: JSON.stringify(topic.exams),
          })),
        });
      }
    });

    revalidatePath(`/subjects/${subject.id}`);
    revalidatePath("/");
    return { success: true, count: consolidatedTopics.length };
  } catch (error) {
    console.error("Error analyzing subject:", error);
    const safe = toSafeError(error, "Fehler bei der AI-Analyse");
    return { success: false, error: safe.message };
  }
}

/**
 * Fetch all whitelisted emails (Admin only)
 */
export async function getWhitelistedEmails(): Promise<WhitelistItem[]> {
  try {
    const { role } = await getRequiredAuth();
    if (role !== "ADMIN") {
      throw new UserFacingError(
        "Nicht autorisiert. Nur Admins können die Whitelist einsehen."
      );
    }
    const adminEmail = getAdminEmail();
    const emails = await prisma.whitelistedEmail.findMany({
      orderBy: { email: "asc" },
    });
    return emails.map((e) => ({
      email: e.email,
      isOwner: e.email.toLowerCase() === adminEmail,
    }));
  } catch (error) {
    console.error("Error fetching whitelist:", error);
    throw toSafeError(error, "Fehler beim Laden der Whitelist");
  }
}

/**
 * Add an email to the whitelist (Admin only)
 */
export async function addWhitelistedEmail(email: string) {
  try {
    const { role } = await getRequiredAuth();
    if (role !== "ADMIN") {
      throw new UserFacingError(
        "Nicht autorisiert. Nur Admins können die Whitelist bearbeiten."
      );
    }
    const emailLower = typeof email === "string" ? normalizeEmail(email) : "";
    if (!emailLower || !SIMPLE_EMAIL_REGEX.test(emailLower) || emailLower.length > 254) {
      throw new UserFacingError("Bitte gib eine gültige E-Mail-Adresse ein.");
    }

    // Check if already whitelisted
    const exists = await prisma.whitelistedEmail.findUnique({
      where: { email: emailLower },
    });
    if (exists) {
      throw new UserFacingError("Diese Email ist bereits whitelisted.");
    }

    await prisma.whitelistedEmail.create({
      data: { email: emailLower },
    });
    return { success: true };
  } catch (error) {
    console.error("Error adding to whitelist:", error);
    throw toSafeError(error, "Fehler beim Hinzufügen zur Whitelist");
  }
}

/**
 * Remove an email from the whitelist (Admin only)
 */
export async function removeWhitelistedEmail(email: string) {
  try {
    const { role } = await getRequiredAuth();
    if (role !== "ADMIN") {
      throw new UserFacingError(
        "Nicht autorisiert. Nur Admins können die Whitelist bearbeiten."
      );
    }
    const emailLower = typeof email === "string" ? normalizeEmail(email) : "";
    if (emailLower === getAdminEmail()) {
      throw new UserFacingError(
        "Der Super-Admin kann nicht von der Whitelist entfernt werden."
      );
    }

    await prisma.whitelistedEmail.delete({
      where: { email: emailLower },
    });
    return { success: true };
  } catch (error) {
    console.error("Error removing from whitelist:", error);
    throw toSafeError(error, "Fehler beim Entfernen von der Whitelist");
  }
}
