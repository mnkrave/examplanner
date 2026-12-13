"use client";

import React, { useState, useTransition, useEffect, useRef, useId } from "react";
import { 
  ArrowLeft, Upload, FolderUp, Trash2, Sparkles, Loader2, AlertCircle, 
  CheckCircle2, FileText, BookOpen, Layers, ClipboardList, HelpCircle,
  ChevronDown, ChevronUp, X, Repeat, RotateCcw, SlidersHorizontal, Undo2, Search
} from "lucide-react";
import Link from "next/link";
import { useSession } from "next-auth/react";
import { upload as uploadToVercelBlob } from "@vercel/blob/client";
import {
  uploadFile,
  registerUploadedBlobFile,
  deleteFile,
  toggleTopicStatus,
  analyzeSubject,
  getSubjectDetail,
  uploadFileFromDrive,
} from "@/app/actions";

interface FileItem {
  id: string;
  name: string;
  type: string;
  mimeType: string;
  createdAt: string;
}

interface SourceLink {
  fileId: string;
  fileName: string;
  fileType: "SLIDES" | "EXERCISES" | "EXAMS";
  page?: number | null;
}

interface SubtopicItem {
  name: string;
  details: string;
}

interface ExamItem {
  name: string;
  details: string;
  type?: "APPLICATION" | "ROTE_LEARNING" | null;
}

interface TopicItem {
  id: string;
  name: string;
  category: string;
  description: string;
  status: string;
  difficulty: string;
  sources: SourceLink[];
  subtopics: SubtopicItem[];
  exercises: SubtopicItem[];
  exams: ExamItem[];
  createdAt: string;
}

const loadScript = (url: string): Promise<void> => {
  return new Promise((resolve, reject) => {
    if (typeof window === "undefined") {
      resolve();
      return;
    }
    const existingScript = document.querySelector(`script[src="${url}"]`);
    if (existingScript) {
      resolve();
      return;
    }
    const script = document.createElement("script");
    script.src = url;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`Fehler beim Laden von: ${url}`));
    document.head.appendChild(script);
  });
};

interface Source {
  fileId: string;
  fileName: string;
  fileType: "SLIDES" | "EXERCISES" | "EXAMS";
  page?: number | null;
}

const buildSafeFileLink = (fileId: string, pageNum?: number | null): string => {
  let link = `/api/files/${encodeURIComponent(fileId)}`;
  if (typeof pageNum === "number" && Number.isInteger(pageNum) && pageNum > 0) {
    link += `#page=${pageNum}`;
  }
  return link;
};

const getLinkForType = (
  sources: Source[],
  targetType: "SLIDES" | "EXERCISES" | "EXAMS",
  detailsText?: string
): string | null => {
  if (!sources || sources.length === 0) return null;
  const matchingSources = sources.filter((s) => s.fileType === targetType);
  if (matchingSources.length === 0) return null;

  const extractPage = (fallbackPage?: number | null): number | null => {
    let pageNum = fallbackPage ?? null;
    if (detailsText) {
      const pageRegex = /(?:S\.|Seite|Folie|page|Folien)\s*(\d+)/i;
      const match = detailsText.match(pageRegex);
      if (match && match[1]) {
        const parsed = parseInt(match[1], 10);
        if (Number.isInteger(parsed) && parsed > 0) {
          pageNum = parsed;
        }
      }
    }
    return pageNum;
  };

  // 1. If only one matching source, construct the link
  if (matchingSources.length === 1) {
    return buildSafeFileLink(matchingSources[0].fileId, extractPage(matchingSources[0].page));
  }

  // 2. If multiple sources, try to match by filename or details
  if (detailsText) {
    for (const source of matchingSources) {
      const cleanFileName = source.fileName.replace(/\.[^/.]+$/, ""); // remove extension
      if (detailsText.toLowerCase().includes(cleanFileName.toLowerCase())) {
        return buildSafeFileLink(source.fileId, extractPage(source.page));
      }
    }
  }

  // Fallback to the first matching source
  return buildSafeFileLink(matchingSources[0].fileId, extractPage(matchingSources[0].page));
};

interface SubjectDetailProps {
  subject: {
    id: string;
    name: string;
    files: FileItem[];
    topics: TopicItem[];
    progress: number;
    createdAt?: string;
    updatedAt?: string;
  };
}

type FileCategory = "SLIDES" | "EXERCISES" | "EXAMS";
type TaskItemType = "subtopic" | "exercise" | "exam";

interface RecentCheckToast {
  key: string;
  topicId: string;
  itemType: TaskItemType;
  itemName: string;
  prevProgress: number;
  newProgress: number;
  target: number;
}

interface UploadCandidate {
  file: File;
  displayName: string;
}

interface UploadProgressState {
  type: FileCategory;
  completed: number;
  total: number;
  currentName: string;
}

interface UploadFeedback {
  kind: "success" | "warning" | "error";
  message: string;
}

interface WebkitFileSystemEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath: string;
}

interface WebkitFileSystemFileEntry extends WebkitFileSystemEntry {
  file: (
    successCallback: (file: File) => void,
    errorCallback?: (err: DOMException) => void
  ) => void;
}

interface WebkitFileSystemDirectoryReader {
  readEntries: (
    successCallback: (entries: WebkitFileSystemEntry[]) => void,
    errorCallback?: (err: DOMException) => void
  ) => void;
}

interface WebkitFileSystemDirectoryEntry extends WebkitFileSystemEntry {
  createReader: () => WebkitFileSystemDirectoryReader;
}

const MAX_UPLOAD_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB via Vercel Blob client upload
const MAX_FILES_PER_UPLOAD = 100;
const MAX_FOLDER_DEPTH = 10;
const UPLOAD_CONCURRENCY = 3;
const SUPPORTED_EXTENSIONS = [".pdf", ".txt", ".md"];
const EXTENSION_TO_MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
};
const CATEGORY_LABELS: Record<FileCategory, string> = {
  SLIDES: "Vorlesungsfolien",
  EXERCISES: "Übungsaufgaben",
  EXAMS: "Altklausuren",
};

const inferClientMimeType = (fileName: string): string => {
  const lower = fileName.toLowerCase();
  const ext = Object.keys(EXTENSION_TO_MIME).find((e) => lower.endsWith(e));
  return ext ? EXTENSION_TO_MIME[ext] : "application/octet-stream";
};

const buildBlobSlug = (displayName: string, originalFileName: string): string => {
  const lower = originalFileName.toLowerCase();
  const ext = SUPPORTED_EXTENSIONS.find((e) => lower.endsWith(e)) || ".pdf";
  const withoutExt = displayName.toLowerCase().endsWith(ext)
    ? displayName.slice(0, -ext.length)
    : displayName;
  const safeBase = withoutExt.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || "dokument";
  return `${safeBase}${ext}`;
};

const isIgnoredSystemEntry = (name: string, relativePath?: string): boolean => {
  const lower = name.toLowerCase();
  if (lower === ".ds_store" || lower === "thumbs.db" || lower === "desktop.ini" || name.startsWith("._")) {
    return true;
  }
  const pathToCheck = relativePath || name;
  const segments = pathToCheck.split("/").filter(Boolean);
  return segments.some((seg) => seg.startsWith(".") || seg === "__MACOSX");
};

const isSupportedDocumentName = (name: string): boolean => {
  const lower = name.toLowerCase();
  return SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
};

const buildDisplayName = (fileName: string, relativePath: string | undefined, stripRootFolder: boolean): string => {
  if (!relativePath) return fileName;
  const segments = relativePath.split("/").filter(Boolean);
  if (segments.length <= 1) return fileName;
  const relevantSegments = stripRootFolder ? segments.slice(1) : segments;
  if (relevantSegments.length <= 1) {
    return relevantSegments[0] || fileName;
  }
  return relevantSegments.join(" - ");
};

const readAllDirectoryEntries = (
  directoryEntry: WebkitFileSystemDirectoryEntry
): Promise<WebkitFileSystemEntry[]> => {
  return new Promise((resolve, reject) => {
    const reader = directoryEntry.createReader();
    const allEntries: WebkitFileSystemEntry[] = [];

    const readBatch = () => {
      reader.readEntries(
        (batch) => {
          if (batch.length === 0) {
            resolve(allEntries);
          } else {
            allEntries.push(...batch);
            readBatch();
          }
        },
        (err) => reject(err)
      );
    };

    readBatch();
  });
};

const collectFilesFromEntry = async (
  entry: WebkitFileSystemEntry,
  stripRootFolder: boolean,
  depth = 0,
  collected: UploadCandidate[] = []
): Promise<UploadCandidate[]> => {
  if (depth > MAX_FOLDER_DEPTH || collected.length >= MAX_FILES_PER_UPLOAD * 3) {
    return collected;
  }

  const relativePath = entry.fullPath.replace(/^\/+/, "");
  if (isIgnoredSystemEntry(entry.name, relativePath)) {
    return collected;
  }

  if (entry.isFile) {
    const fileEntry = entry as WebkitFileSystemFileEntry;
    const file = await new Promise<File>((resolve, reject) => {
      fileEntry.file(resolve, reject);
    });
    collected.push({
      file,
      displayName: buildDisplayName(file.name, relativePath, stripRootFolder),
    });
  } else if (entry.isDirectory) {
    const dirEntry = entry as WebkitFileSystemDirectoryEntry;
    const children = await readAllDirectoryEntries(dirEntry);
    for (const child of children) {
      await collectFilesFromEntry(child, stripRootFolder, depth + 1, collected);
    }
  }

  return collected;
};

const extractCandidatesFromDataTransfer = async (dataTransfer: DataTransfer): Promise<UploadCandidate[]> => {
  const items = Array.from(dataTransfer.items || []);
  const entries = items
    .map((item) => {
      const webkitGetter = (item as DataTransferItem & { webkitGetAsEntry?: () => WebkitFileSystemEntry | null }).webkitGetAsEntry;
      return webkitGetter ? webkitGetter.call(item) : null;
    })
    .filter((entry): entry is WebkitFileSystemEntry => entry !== null);

  if (entries.length > 0) {
    const directoryCount = entries.filter((e) => e.isDirectory).length;
    const stripRootFolder = entries.length === 1 && directoryCount === 1;
    const candidates: UploadCandidate[] = [];
    for (const entry of entries) {
      await collectFilesFromEntry(entry, stripRootFolder, 0, candidates);
    }
    return candidates;
  }

  return Array.from(dataTransfer.files || []).map((file) => ({
    file,
    displayName: file.name,
  }));
};

export default function SubjectDetail({ subject: initialSubject }: SubjectDetailProps) {
  const { data: session } = useSession();
  const [subject, setSubject] = useState(initialSubject);
  const [activeTab, setActiveTab] = useState<"checklist" | "files" | "todo">("checklist");
  const [uploadingType, setUploadingType] = useState<FileCategory | null>(null);
  const [uploadProgress, setUploadProgress] = useState<UploadProgressState | null>(null);
  const [uploadFeedback, setUploadFeedback] = useState<UploadFeedback | null>(null);
  const [dragOverType, setDragOverType] = useState<FileCategory | null>(null);
  const [deletingFileId, setDeletingFileId] = useState<string | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analysisStep, setAnalysisStep] = useState(0); // 0: Idle, 1: Slides, 2: Exercises, 3: Exams, 4: Synthesizer
  const [error, setError] = useState<string | null>(null);
  const [expandedTopics, setExpandedTopics] = useState<Record<string, boolean>>({});
  const [taskProgress, setTaskProgress] = useState<Record<string, number>>({});
  const [taskTargets, setTaskTargets] = useState<Record<string, number>>({});
  const [recentCheckToast, setRecentCheckToast] = useState<RecentCheckToast | null>(null);
  const [repeatFilter, setRepeatFilter] = useState<"all" | TaskItemType>("exercise");
  const [repeatSearch, setRepeatSearch] = useState("");
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const repeatDialogRef = useRef<HTMLDialogElement>(null);
  const repeatDialogTitleId = useId();

  useEffect(() => {
    const savedTargetsRaw = localStorage.getItem(`task-targets-${subject.id}`);
    const savedProgressRaw = localStorage.getItem(`task-progress-${subject.id}`);
    const legacyCompletedRaw = localStorage.getItem(`completed-items-${subject.id}`);

    const parsedTargets: Record<string, number> = {};
    if (savedTargetsRaw) {
      try {
        const raw = JSON.parse(savedTargetsRaw);
        if (raw && typeof raw === "object") {
          for (const [k, v] of Object.entries(raw)) {
            const num = Number(v);
            if (num === 2 || num === 3) {
              parsedTargets[k] = num;
            }
          }
        }
      } catch (e) {
        console.error("Failed to parse task targets", e);
      }
    }

    const parsedProgress: Record<string, number> = {};
    if (savedProgressRaw) {
      try {
        const raw = JSON.parse(savedProgressRaw);
        if (raw && typeof raw === "object") {
          for (const [k, v] of Object.entries(raw)) {
            const num = Number(v);
            if (Number.isInteger(num) && num > 0) {
              parsedProgress[k] = Math.min(3, num);
            }
          }
        }
      } catch (e) {
        console.error("Failed to parse task progress", e);
      }
    }

    // Backwards-compatible migration from legacy boolean completed-items
    if (legacyCompletedRaw) {
      try {
        const legacy = JSON.parse(legacyCompletedRaw);
        if (legacy && typeof legacy === "object") {
          for (const [k, v] of Object.entries(legacy)) {
            if (v === true && !(k in parsedProgress)) {
              parsedProgress[k] = 1;
            }
          }
        }
      } catch (e) {
        console.error("Failed to parse legacy completed items", e);
      }
    }

    setTaskTargets(parsedTargets);
    setTaskProgress(parsedProgress);
  }, [subject.id]);

  // Progressive enhancement: light-dismiss fallback for browsers without native dialog `closedby` (e.g. Safari)
  useEffect(() => {
    const dialog = repeatDialogRef.current;
    if (!dialog || typeof HTMLDialogElement === "undefined" || "closedBy" in HTMLDialogElement.prototype) {
      return;
    }

    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };

    let pressedOutside = false;
    const onPointerDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onPointerUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e)) {
        dialog.close();
      }
      pressedOutside = false;
    };

    dialog.addEventListener("pointerdown", onPointerDown);
    dialog.addEventListener("pointerup", onPointerUp);
    return () => {
      dialog.removeEventListener("pointerdown", onPointerDown);
      dialog.removeEventListener("pointerup", onPointerUp);
    };
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const persistTaskState = (nextProgress: Record<string, number>, nextTargets: Record<string, number>) => {
    localStorage.setItem(`task-progress-${subject.id}`, JSON.stringify(nextProgress));
    localStorage.setItem(`task-targets-${subject.id}`, JSON.stringify(nextTargets));

    // Keep legacy key synced for backwards compatibility
    const legacyMap: Record<string, boolean> = {};
    const allKeys = new Set([...Object.keys(nextProgress), ...Object.keys(nextTargets)]);
    for (const k of allKeys) {
      const target = nextTargets[k] || 1;
      const prog = nextProgress[k] || 0;
      if (prog >= target) {
        legacyMap[k] = true;
      }
    }
    localStorage.setItem(`completed-items-${subject.id}`, JSON.stringify(legacyMap));
  };

  const getTaskKey = (topicId: string, itemType: TaskItemType, itemName: string) =>
    `${topicId}-${itemType}-${itemName}`;

  const getTaskTarget = (key: string): number => {
    const t = taskTargets[key] || 1;
    return Math.min(3, Math.max(1, t));
  };

  const getTaskProgress = (key: string): number => {
    const target = getTaskTarget(key);
    const p = taskProgress[key] || 0;
    return Math.min(target, Math.max(0, p));
  };

  const isTaskFullyDone = (key: string): boolean => getTaskProgress(key) >= getTaskTarget(key);

  const scheduleToastDismiss = () => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(() => {
      setRecentCheckToast(null);
    }, 6500);
  };

  const handleCheckboxClick = (
    topicId: string,
    itemType: TaskItemType,
    itemName: string,
    boxIndex?: number
  ) => {
    const key = getTaskKey(topicId, itemType, itemName);
    const target = getTaskTarget(key);
    const prevProgress = getTaskProgress(key);

    let newProgress: number;
    if (typeof boxIndex === "number") {
      newProgress = boxIndex < prevProgress ? boxIndex : boxIndex + 1;
    } else {
      newProgress = prevProgress >= target ? 0 : prevProgress + 1;
    }

    const updatedProgress = { ...taskProgress };
    if (newProgress <= 0) {
      delete updatedProgress[key];
    } else {
      updatedProgress[key] = newProgress;
    }

    setTaskProgress(updatedProgress);
    persistTaskState(updatedProgress, taskTargets);

    // When a task reaches completion (e.g. 1/1), offer instant 1-click activation of an additional checkbox
    if (newProgress === target && newProgress > prevProgress && target < 3) {
      setRecentCheckToast({
        key,
        topicId,
        itemType,
        itemName,
        prevProgress,
        newProgress,
        target,
      });
      scheduleToastDismiss();
    } else if (recentCheckToast?.key === key) {
      setRecentCheckToast(null);
    }
  };

  const setTaskTargetCount = (key: string, newTarget: 1 | 2 | 3) => {
    const updatedTargets = { ...taskTargets };
    if (newTarget === 1) {
      delete updatedTargets[key];
    } else {
      updatedTargets[key] = newTarget;
    }

    const updatedProgress = { ...taskProgress };
    if ((updatedProgress[key] || 0) > newTarget) {
      updatedProgress[key] = newTarget;
    }

    setTaskTargets(updatedTargets);
    setTaskProgress(updatedProgress);
    persistTaskState(updatedProgress, updatedTargets);
  };

  const toggleRepeatTarget = (topicId: string, itemType: TaskItemType, itemName: string) => {
    const key = getTaskKey(topicId, itemType, itemName);
    const currentTarget = getTaskTarget(key);
    const nextTarget: 1 | 2 = currentTarget === 1 ? 2 : 1;
    setTaskTargetCount(key, nextTarget);
    if (recentCheckToast?.key === key) {
      setRecentCheckToast(null);
    }
  };

  const handleActivateNextCheckboxFromToast = () => {
    if (!recentCheckToast) return;
    const nextTarget = Math.min(3, recentCheckToast.target + 1) as 2 | 3;
    setTaskTargetCount(recentCheckToast.key, nextTarget);
    setRecentCheckToast(null);
  };

  const handleUndoFromToast = () => {
    if (!recentCheckToast) return;
    const updatedProgress = { ...taskProgress };
    if (recentCheckToast.prevProgress <= 0) {
      delete updatedProgress[recentCheckToast.key];
    } else {
      updatedProgress[recentCheckToast.key] = recentCheckToast.prevProgress;
    }
    setTaskProgress(updatedProgress);
    persistTaskState(updatedProgress, taskTargets);
    setRecentCheckToast(null);
  };

  const setBulkTaskTargets = (filter: "all" | TaskItemType, newTarget: 1 | 2 | 3) => {
    const updatedTargets = { ...taskTargets };
    const updatedProgress = { ...taskProgress };

    const applyForKey = (key: string) => {
      if (newTarget === 1) {
        delete updatedTargets[key];
      } else {
        updatedTargets[key] = newTarget;
      }
      if ((updatedProgress[key] || 0) > newTarget) {
        updatedProgress[key] = newTarget;
      }
    };

    subject.topics.forEach((topic) => {
      if (filter === "all" || filter === "subtopic") {
        topic.subtopics.forEach((sub) => applyForKey(getTaskKey(topic.id, "subtopic", sub.name)));
      }
      if (filter === "all" || filter === "exercise") {
        topic.exercises.forEach((ex) => applyForKey(getTaskKey(topic.id, "exercise", ex.name)));
      }
      if (filter === "all" || filter === "exam") {
        topic.exams.forEach((exam) => applyForKey(getTaskKey(topic.id, "exam", exam.name)));
      }
    });

    setTaskTargets(updatedTargets);
    setTaskProgress(updatedProgress);
    persistTaskState(updatedProgress, updatedTargets);
  };

  const openRepeatDialog = () => {
    const hasExercises = subject.topics.some((t) => t.exercises.length > 0);
    setRepeatFilter(hasExercises ? "exercise" : "all");
    setRepeatSearch("");
    repeatDialogRef.current?.showModal();
  };

  const multiRepeatCount = Object.values(taskTargets).filter((t) => t > 1).length;

  const [isPending, startTransition] = useTransition();

  const toggleExpand = (id: string) => {
    setExpandedTopics((prev) => ({
      ...prev,
      [id]: !prev[id],
    }));
  };

  // Categories of files
  const slidesFiles = subject.files.filter(f => f.type === "SLIDES");
  const exercisesFiles = subject.files.filter(f => f.type === "EXERCISES");
  const examsFiles = subject.files.filter(f => f.type === "EXAMS");

  // Compute unchecked tasks (remains open until progress >= target)
  interface UncheckedTask {
    topicId: string;
    topicName: string;
    type: TaskItemType;
    name: string;
    details: string;
  }

  const uncheckedTasks: UncheckedTask[] = [];
  subject.topics.forEach((topic) => {
    topic.subtopics.forEach((sub) => {
      const key = getTaskKey(topic.id, "subtopic", sub.name);
      if (!isTaskFullyDone(key)) {
        uncheckedTasks.push({
          topicId: topic.id,
          topicName: topic.name,
          type: "subtopic",
          name: sub.name,
          details: sub.details,
        });
      }
    });
    topic.exercises.forEach((ex) => {
      const key = getTaskKey(topic.id, "exercise", ex.name);
      if (!isTaskFullyDone(key)) {
        uncheckedTasks.push({
          topicId: topic.id,
          topicName: topic.name,
          type: "exercise",
          name: ex.name,
          details: ex.details,
        });
      }
    });
    topic.exams.forEach((exam) => {
      const key = getTaskKey(topic.id, "exam", exam.name);
      if (!isTaskFullyDone(key)) {
        uncheckedTasks.push({
          topicId: topic.id,
          topicName: topic.name,
          type: "exam",
          name: exam.name,
          details: exam.details,
        });
      }
    });
  });

  const topicsWithTodo = subject.topics
    .map((topic) => {
      const subtopics = topic.subtopics.filter(
        (sub) => !isTaskFullyDone(getTaskKey(topic.id, "subtopic", sub.name))
      );
      const exercises = topic.exercises.filter(
        (ex) => !isTaskFullyDone(getTaskKey(topic.id, "exercise", ex.name))
      );
      const exams = topic.exams.filter(
        (exam) => !isTaskFullyDone(getTaskKey(topic.id, "exam", exam.name))
      );
      return {
        ...topic,
        subtopics,
        exercises,
        exams,
        hasTodo: subtopics.length > 0 || exercises.length > 0 || exams.length > 0,
      };
    })
    .filter((t) => t.hasTodo);

  const renderTaskRow = (
    topic: TopicItem,
    itemType: TaskItemType,
    item: { name: string; details: string; type?: "APPLICATION" | "ROTE_LEARNING" | null },
    idx: number
  ) => {
    const key = getTaskKey(topic.id, itemType, item.name);
    const target = getTaskTarget(key);
    const progress = getTaskProgress(key);
    const isFullyDone = progress >= target;
    const sourceType: FileCategory =
      itemType === "subtopic" ? "SLIDES" : itemType === "exercise" ? "EXERCISES" : "EXAMS";
    const link = getLinkForType(topic.sources, sourceType, item.details);

    const accentChecked =
      itemType === "subtopic"
        ? "bg-blue-500 border-blue-500 text-slate-950 shadow-[0_0_8px_rgba(59,130,246,0.3)]"
        : itemType === "exercise"
        ? "bg-indigo-500 border-indigo-500 text-slate-950 shadow-[0_0_8px_rgba(99,102,241,0.3)]"
        : "bg-purple-500 border-purple-500 text-slate-950 shadow-[0_0_8px_rgba(168,85,247,0.3)]";

    const linkHoverClass =
      itemType === "subtopic"
        ? "group-hover/link:text-blue-400"
        : itemType === "exercise"
        ? "group-hover/link:text-indigo-400"
        : "group-hover/link:text-purple-400";

    const titleContent = (
      <>
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={`font-medium transition-all ${
              link ? `${linkHoverClass} group-hover/link:underline` : "group-hover:text-slate-200"
            } ${
              isFullyDone
                ? "text-slate-500 line-through decoration-slate-600"
                : "text-slate-300"
            }`}
          >
            {item.name}
          </span>
          {target > 1 && (
            <span
              className={`inline-flex items-center px-1.5 py-0.5 rounded text-[9px] font-bold tracking-wide border ${
                isFullyDone
                  ? "bg-emerald-500/10 border-emerald-500/20 text-emerald-400"
                  : progress > 0
                  ? "bg-amber-500/15 border-amber-500/30 text-amber-300"
                  : "bg-indigo-500/10 border-indigo-500/25 text-indigo-300"
              }`}
              title={`${progress} von ${target} Durchgängen erledigt`}
            >
              {progress}/{target}
            </span>
          )}
          {itemType === "exam" && item.type && (
            <span
              className={`inline-flex items-center px-1.5 py-0.5 rounded text-[8px] font-semibold tracking-wide border uppercase transition-all shadow-sm ${
                item.type === "APPLICATION"
                  ? "bg-emerald-500/10 border-emerald-500/20 text-emerald-400 shadow-[0_0_8px_rgba(16,185,129,0.2)]"
                  : "bg-amber-500/10 border-amber-500/20 text-amber-400 shadow-[0_0_8px_rgba(245,158,11,0.2)]"
              } ${isFullyDone ? "opacity-40" : ""}`}
            >
              {item.type === "APPLICATION" ? "Anwendung" : "Auswendiglernen"}
            </span>
          )}
        </div>
        {item.details && (
          <span
            className={`block text-[10px] mt-0.5 transition-all ${
              isFullyDone
                ? "text-slate-600"
                : link
                ? "text-slate-500 group-hover/link:text-slate-400"
                : "text-slate-500"
            }`}
          >
            {item.details}
          </span>
        )}
      </>
    );

    return (
      <li key={idx} className="flex items-start gap-2 text-xs leading-relaxed group">
        {/* 1, 2, or 3 checkboxes side-by-side */}
        <div className="mt-0.5 flex items-center gap-1 shrink-0">
          {Array.from({ length: target }).map((_, boxIdx) => {
            const isBoxChecked = boxIdx < progress;
            return (
              <button
                key={boxIdx}
                type="button"
                role="checkbox"
                aria-checked={isBoxChecked}
                aria-label={`${item.name} – Durchgang ${boxIdx + 1} von ${target}`}
                title={
                  target > 1
                    ? `Durchgang ${boxIdx + 1} von ${target}`
                    : isBoxChecked
                    ? "Als offen markieren"
                    : "Als erledigt abhaken"
                }
                onClick={(e) => {
                  e.stopPropagation();
                  handleCheckboxClick(topic.id, itemType, item.name, boxIdx);
                }}
                className={`w-4 h-4 rounded border flex items-center justify-center transition-all cursor-pointer ${
                  isBoxChecked
                    ? accentChecked
                    : "border-slate-700 bg-slate-950/60 hover:border-slate-500 text-transparent"
                }`}
              >
                <svg className="w-2.5 h-2.5 stroke-current stroke-[3] fill-none" viewBox="0 0 24 24">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              </button>
            );
          })}
        </div>

        {/* Task Label / Deep Link */}
        {link ? (
          <a
            href={link}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="select-none flex-grow min-w-0 block group/link"
          >
            {titleContent}
          </a>
        ) : (
          <div
            onClick={() => handleCheckboxClick(topic.id, itemType, item.name)}
            className="cursor-pointer select-none flex-grow min-w-0"
          >
            {titleContent}
          </div>
        )}

        {/* Inline 2nd Checkbox Quick Toggle */}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            toggleRepeatTarget(topic.id, itemType, item.name);
          }}
          title={
            target === 1
              ? isFullyDone
                ? "Nochmal machen – 2. Checkbox aktivieren"
                : "Auf 2× setzen (2. Checkbox aktivieren)"
              : `Wiederholung (${target}×) auf 1× zurücksetzen`
          }
          aria-label={
            target === 1
              ? `2. Checkbox für ${item.name} aktivieren`
              : `Wiederholung für ${item.name} auf 1× zurücksetzen`
          }
          className={`mt-0.5 shrink-0 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md border text-[9px] font-bold transition-all cursor-pointer ${
            target > 1
              ? "bg-indigo-500/15 border-indigo-500/30 text-indigo-300 hover:bg-rose-500/15 hover:border-rose-500/30 hover:text-rose-300"
              : isFullyDone
              ? "bg-slate-900/90 border-indigo-500/30 text-indigo-300 hover:bg-indigo-500/20"
              : "opacity-40 group-hover:opacity-100 focus-visible:opacity-100 bg-slate-950/60 border-slate-800 text-slate-400 hover:border-indigo-500/40 hover:text-indigo-300"
          }`}
        >
          <RotateCcw size={9} />
          <span>{target > 1 ? `${target}×` : isFullyDone ? "+2." : "2×"}</span>
        </button>
      </li>
    );
  };

  // Upload multiple files (from multi-file picker, folder picker, or drag & drop)
  const uploadFileCandidates = async (candidates: UploadCandidate[], type: FileCategory) => {
    if (candidates.length === 0) return;

    const validCandidates: UploadCandidate[] = [];
    let unsupportedCount = 0;
    let oversizedCount = 0;
    let emptyCount = 0;

    for (const candidate of candidates) {
      const relativePath = (candidate.file as File & { webkitRelativePath?: string }).webkitRelativePath;
      if (isIgnoredSystemEntry(candidate.file.name, relativePath)) {
        continue;
      }
      if (!isSupportedDocumentName(candidate.file.name)) {
        unsupportedCount++;
        continue;
      }
      if (candidate.file.size === 0) {
        emptyCount++;
        continue;
      }
      if (candidate.file.size > MAX_UPLOAD_SIZE_BYTES) {
        oversizedCount++;
        continue;
      }
      validCandidates.push(candidate);
    }

    let truncatedCount = 0;
    let queue = validCandidates;
    if (queue.length > MAX_FILES_PER_UPLOAD) {
      truncatedCount = queue.length - MAX_FILES_PER_UPLOAD;
      queue = queue.slice(0, MAX_FILES_PER_UPLOAD);
    }

    const skipNotes: string[] = [];
    if (unsupportedCount > 0) {
      skipNotes.push(`${unsupportedCount} nicht unterstützt (nur PDF, TXT, MD)`);
    }
    if (oversizedCount > 0) {
      skipNotes.push(`${oversizedCount} zu groß (> 50 MB)`);
    }
    if (emptyCount > 0) {
      skipNotes.push(`${emptyCount} leer`);
    }
    if (truncatedCount > 0) {
      skipNotes.push(`${truncatedCount} über dem Limit von ${MAX_FILES_PER_UPLOAD} Dateien pro Upload`);
    }

    if (queue.length === 0) {
      setUploadFeedback({
        kind: "error",
        message:
          skipNotes.length > 0
            ? `Keine gültigen Dokumente gefunden (${skipNotes.join(", ")}).`
            : "Keine unterstützten Dateien (PDF, TXT, MD) im ausgewählten Ordner gefunden.",
      });
      return;
    }

    setUploadingType(type);
    setError(null);
    setUploadFeedback(null);
    setUploadProgress({
      type,
      completed: 0,
      total: queue.length,
      currentName: queue[0].displayName,
    });

    let completedCount = 0;
    let uploadedCount = 0;
    const failedNames: string[] = [];
    let nextIndex = 0;

    const worker = async () => {
      while (nextIndex < queue.length) {
        const currentIndex = nextIndex++;
        const item = queue[currentIndex];
        setUploadProgress({
          type,
          completed: completedCount,
          total: queue.length,
          currentName: item.displayName,
        });

        try {
          let newFile: FileItem;
          const contentType = inferClientMimeType(item.file.name);
          const blobPathname = `subjects/${subject.id}/${buildBlobSlug(item.displayName, item.file.name)}`;

          try {
            // Primary path: direct browser-to-Private-Vercel-Blob upload (bypasses 4.5 MB Serverless limit)
            const blob = await uploadToVercelBlob(blobPathname, item.file, {
              access: "private",
              handleUploadUrl: "/api/files/upload",
              clientPayload: JSON.stringify({ subjectId: subject.id, type }),
              contentType,
              multipart: item.file.size > 4 * 1024 * 1024,
            });

            newFile = await registerUploadedBlobFile({
              subjectId: subject.id,
              type,
              displayName: item.displayName,
              blobPathname: blob.pathname,
            });
          } catch (blobErr) {
            const msg = blobErr instanceof Error ? blobErr.message : String(blobErr);
            if (!msg.includes("BLOB_NOT_CONFIGURED")) {
              throw blobErr;
            }
            // Fallback for local/Docker environments without Vercel Blob configured
            const formData = new FormData();
            formData.append("subjectId", subject.id);
            formData.append("type", type);
            formData.append("file", item.file);
            formData.append("displayName", item.displayName);
            newFile = await uploadFile(formData);
          }

          uploadedCount++;
          setSubject((prev) => ({
            ...prev,
            files: [
              {
                id: newFile.id,
                name: newFile.name,
                type: newFile.type,
                mimeType: newFile.mimeType,
                createdAt: newFile.createdAt,
              },
              ...prev.files,
            ],
          }));
        } catch (err) {
          console.error(`Failed to upload ${item.displayName}:`, err);
          failedNames.push(item.displayName);
        } finally {
          completedCount++;
          setUploadProgress({
            type,
            completed: completedCount,
            total: queue.length,
            currentName: item.displayName,
          });
        }
      }
    };

    try {
      const workerCount = Math.min(UPLOAD_CONCURRENCY, queue.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      const issues: string[] = [...skipNotes];
      if (failedNames.length > 0) {
        const preview = failedNames.slice(0, 3).join(", ");
        const more = failedNames.length > 3 ? ` (+${failedNames.length - 3} weitere)` : "";
        issues.push(`${failedNames.length} fehlgeschlagen: ${preview}${more}`);
      }

      if (uploadedCount === 0) {
        setUploadFeedback({
          kind: "error",
          message: `Upload fehlgeschlagen (${issues.join("; ")}).`,
        });
      } else if (issues.length > 0) {
        setUploadFeedback({
          kind: "warning",
          message: `${uploadedCount} ${uploadedCount === 1 ? "Datei" : "Dateien"} unter ${CATEGORY_LABELS[type]} hochgeladen. Hinweise: ${issues.join("; ")}.`,
        });
      } else {
        setUploadFeedback({
          kind: "success",
          message: `${uploadedCount} ${uploadedCount === 1 ? "Datei" : "Dateien"} erfolgreich unter ${CATEGORY_LABELS[type]} hochgeladen.`,
        });
      }
    } finally {
      setUploadingType(null);
      setUploadProgress(null);
    }
  };

  // Handle multi-file or folder input selection
  const handleFileUpload = async (
    e: React.ChangeEvent<HTMLInputElement>,
    type: FileCategory,
    isFolderSelection = false
  ) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;

    const candidates: UploadCandidate[] = Array.from(fileList).map((file) => {
      const relativePath = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
      return {
        file,
        displayName: isFolderSelection
          ? buildDisplayName(file.name, relativePath, true)
          : file.name,
      };
    });

    // Reset input immediately so selecting the same files/folder again triggers onChange
    e.target.value = "";
    await uploadFileCandidates(candidates, type);
  };

  // Handle Drag & Drop of files and entire folders onto a category card
  const handleDragOver = (e: React.DragEvent<HTMLDivElement>, type: FileCategory) => {
    e.preventDefault();
    e.stopPropagation();
    if (uploadingType !== null) return;
    e.dataTransfer.dropEffect = "copy";
    if (dragOverType !== type) {
      setDragOverType(type);
    }
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>, type: FileCategory) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    if (dragOverType === type) {
      setDragOverType(null);
    }
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>, type: FileCategory) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOverType(null);
    if (uploadingType !== null) return;

    try {
      const candidates = await extractCandidatesFromDataTransfer(e.dataTransfer);
      await uploadFileCandidates(candidates, type);
    } catch (err) {
      console.error("Drop processing failed:", err);
      setUploadFeedback({
        kind: "error",
        message: "Fehler beim Lesen der abgelegten Dateien oder Ordner.",
      });
    }
  };

  // Handle file picker from Google Drive (supports multi-select)
  const handleGoogleDrivePicker = async (type: FileCategory) => {
    const accessToken = (session as any)?.accessToken;
    if (!accessToken) {
      setUploadFeedback({
        kind: "error",
        message: "Bitte melde dich mit Google an, um direkt aus Google Drive hochzuladen.",
      });
      return;
    }

    const developerKey = process.env.NEXT_PUBLIC_GOOGLE_API_KEY;
    if (!developerKey) {
      setUploadFeedback({
        kind: "error",
        message: "Google API-Key (NEXT_PUBLIC_GOOGLE_API_KEY) fehlt in den Umgebungsvariablen.",
      });
      return;
    }

    setUploadingType(type);
    setError(null);
    setUploadFeedback(null);

    try {
      // Load the Google API loader script
      await loadScript("https://apis.google.com/js/api.js");

      // Load client and picker libraries
      await new Promise<void>((resolve, reject) => {
        // @ts-ignore
        window.gapi.load("client:picker", {
          callback: resolve,
          onerror: () => reject(new Error("Fehler beim Laden der Google-Bibliotheken")),
          timeout: 5000,
          ontimeout: () => reject(new Error("Timeout beim Laden der Google-Bibliotheken"))
        });
      });

      // Create Picker View with folder navigation starting at root
      // @ts-ignore
      const view = new google.picker.DocsView(google.picker.ViewId.DOCS);
      view.setIncludeFolders(true);
      view.setSelectFolderEnabled(false);
      view.setParent('root');
      view.setMimeTypes("application/pdf,text/plain,text/markdown");

      // @ts-ignore
      const picker = new google.picker.PickerBuilder()
        .addView(view)
        // @ts-expect-error Google Picker global is loaded dynamically
        .enableFeature(google.picker.Feature.MULTISELECT_ENABLED)
        .setOAuthToken(accessToken)
        .setDeveloperKey(developerKey)
        .setCallback(async (data: any) => {
          // @ts-ignore
          if (data.action === google.picker.Action.PICKED) {
            const docs = Array.isArray(data.docs) ? data.docs : [];
            if (docs.length === 0) {
              setUploadingType(null);
              return;
            }

            setUploadingType(type);
            setUploadProgress({
              type,
              completed: 0,
              total: docs.length,
              currentName: docs[0].name || "Google Drive Datei",
            });

            let completedCount = 0;
            let uploadedCount = 0;
            const failedNames: string[] = [];

            try {
              for (const doc of docs) {
                const fileName = doc.name || "Drive-Dokument";
                setUploadProgress({
                  type,
                  completed: completedCount,
                  total: docs.length,
                  currentName: fileName,
                });
                try {
                  const result = await uploadFileFromDrive(subject.id, doc.id, fileName, doc.mimeType, type);
                  uploadedCount++;
                  setSubject((prev) => ({
                    ...prev,
                    files: [
                      {
                        id: result.id,
                        name: result.name,
                        type: result.type,
                        mimeType: result.mimeType,
                        createdAt: result.createdAt
                      },
                      ...prev.files
                    ]
                  }));
                } catch (err) {
                  console.error(`Drive upload failed for ${fileName}:`, err);
                  failedNames.push(fileName);
                } finally {
                  completedCount++;
                  setUploadProgress({
                    type,
                    completed: completedCount,
                    total: docs.length,
                    currentName: fileName,
                  });
                }
              }

              if (failedNames.length > 0 && uploadedCount > 0) {
                setUploadFeedback({
                  kind: "warning",
                  message: `${uploadedCount} Drive-${uploadedCount === 1 ? "Datei" : "Dateien"} hochgeladen, ${failedNames.length} fehlgeschlagen (${failedNames.slice(0, 3).join(", ")}).`,
                });
              } else if (uploadedCount > 0) {
                setUploadFeedback({
                  kind: "success",
                  message: `${uploadedCount} Drive-${uploadedCount === 1 ? "Datei" : "Dateien"} erfolgreich unter ${CATEGORY_LABELS[type]} hochgeladen.`,
                });
              } else {
                setUploadFeedback({
                  kind: "error",
                  message: "Download aus Google Drive fehlgeschlagen.",
                });
              }
            } finally {
              setUploadingType(null);
              setUploadProgress(null);
            }
          } else if (data.action === "cancel") {
            setUploadingType(null);
            setUploadProgress(null);
          }
        })
        .build();

      picker.setVisible(true);
    } catch (err: any) {
      console.error("Picker error:", err);
      setUploadFeedback({
        kind: "error",
        message: err.message || "Fehler beim Starten des Google Drive Pickers.",
      });
      setUploadingType(null);
      setUploadProgress(null);
    }
  };

  // Handle file deletion
  const handleDeleteFile = async (fileId: string, fileName: string) => {
    if (!confirm(`Möchtest du die Datei "${fileName}" wirklich löschen?`)) {
      return;
    }

    setDeletingFileId(fileId);
    try {
      await deleteFile(subject.id, fileId);
      setSubject((prev) => ({
        ...prev,
        files: prev.files.filter(f => f.id !== fileId)
      }));
    } catch (err: any) {
      alert(err.message || "Fehler beim Löschen");
    } finally {
      setDeletingFileId(null);
    }
  };

  // Handle toggling topic traffic light
  const handleToggleStatus = async (topicId: string, newStatus: "RED" | "YELLOW" | "GREEN") => {
    startTransition(async () => {
      try {
        await toggleTopicStatus(subject.id, topicId, newStatus);
        
        // Update local state and recalculate progress
        setSubject((prev) => {
          const updatedTopics = prev.topics.map(t => 
            t.id === topicId ? { ...t, status: newStatus } : t
          );
          
          // Recalculate progress
          let score = 0;
          for (const t of updatedTopics) {
            if (t.status === "GREEN") score += 1.0;
            else if (t.status === "YELLOW") score += 0.5;
          }
          const progress = updatedTopics.length > 0 ? Math.round((score / updatedTopics.length) * 100) : 0;

          return {
            ...prev,
            topics: updatedTopics,
            progress
          };
        });
      } catch (err: any) {
        alert(err.message || "Fehler beim Ändern des Status");
      }
    });
  };

  // Trigger AI Multi-Agent Analysis
  const handleAnalyze = async () => {
    if (subject.files.length === 0) {
      alert("Lade zuerst mindestens eine Datei (Vorlesung, Übung oder Altklausur) hoch.");
      return;
    }

    setIsAnalyzing(true);
    setError(null);

    // Simulate stepping through stages for user visual satisfaction
    const stepDuration = 1500;
    
    // Step 1: Text aus Dateien extrahieren
    setAnalysisStep(1);
    await new Promise((r) => setTimeout(r, stepDuration));
    
    // Step 2: Dokumente verarbeiten
    setAnalysisStep(2);
    await new Promise((r) => setTimeout(r, stepDuration));

    // Step 3: AI-Analyse vorbereiten
    setAnalysisStep(3);
    await new Promise((r) => setTimeout(r, stepDuration));

    // Step 4: Themen & Aufgaben konsolidieren
    setAnalysisStep(4);


    try {
      const result = await analyzeSubject(subject.id);
      
      if (!result.success) {
        setError(result.error || "Fehler bei der AI-Analyse");
        setAnalysisStep(0);
        setIsAnalyzing(false);
        return;
      }
      
      // Re-fetch details to sync the final checklist
      // To keep it simple, we reload or re-fetch details
      const updated = await getSubjectDetail(subject.id);
      if (updated) {
        // Map null safety
        setSubject({
          id: updated.id,
          name: updated.name,
          files: updated.files,
          topics: updated.topics,
          progress: updated.progress
        });
      }
      
      setAnalysisStep(0);
      setIsAnalyzing(false);
      setActiveTab("checklist");
    } catch (err: any) {
      setError(err.message || "Fehler bei der Analyse");
      setAnalysisStep(0);
      setIsAnalyzing(false);
    }
  };

  // Helper styles for traffic light colors
  const getTopicBorderGlow = (status: string) => {
    if (status === "GREEN") return "glow-green border-emerald-500/30 bg-emerald-950/5";
    if (status === "YELLOW") return "glow-yellow border-amber-500/30 bg-amber-950/5";
    return "glow-red border-rose-500/30 bg-rose-950/5";
  };

  const getProgressColorClass = (progress: number) => {
    if (progress >= 80) return "text-emerald-400 bg-emerald-500/10 border-emerald-500/20";
    if (progress >= 50) return "text-amber-400 bg-amber-500/10 border-amber-500/20";
    return "text-rose-400 bg-rose-500/10 border-rose-500/20";
  };

  const getProgressBarClass = (progress: number) => {
    if (progress >= 80) return "bg-gradient-to-r from-emerald-500 to-teal-400 shadow-[0_0_12px_rgba(16,185,129,0.4)]";
    if (progress >= 50) return "bg-gradient-to-r from-amber-500 to-yellow-400 shadow-[0_0_12px_rgba(245,158,11,0.4)]";
    return "bg-gradient-to-r from-rose-500 to-orange-400 shadow-[0_0_12px_rgba(239,68,68,0.4)]";
  };

  return (
    <div className="w-full max-w-7xl mx-auto px-4 py-8 md:py-12 relative">
      
      {/* Back navigation */}
      <Link
        href="/"
        className="inline-flex items-center gap-2 text-slate-400 hover:text-slate-200 mb-8 transition-colors text-sm font-semibold group"
      >
        <ArrowLeft size={16} className="group-hover:-translate-x-1 transition-transform" />
        Zurück zur Übersicht
      </Link>

      {/* Header Info */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-6 mb-10">
        <div>
          <h1 className="text-3xl md:text-4xl font-extrabold text-slate-100">{subject.name}</h1>
          <p className="text-slate-400 mt-1">Erstelle deine Klausurthemen-Ampel über AI-Analyse.</p>
        </div>

        {/* Big AI Trigger Button */}
        <button
          onClick={handleAnalyze}
          disabled={isAnalyzing || subject.files.length === 0}
          className="flex items-center justify-center gap-2 bg-gradient-to-r from-violet-600 to-indigo-600 hover:from-violet-500 hover:to-indigo-500 text-white font-bold px-6 py-3.5 rounded-xl transition-all duration-300 shadow-[0_0_25px_rgba(99,102,241,0.3)] hover:shadow-[0_0_35px_rgba(99,102,241,0.5)] hover:-translate-y-0.5 disabled:opacity-50 disabled:cursor-not-allowed disabled:transform-none disabled:shadow-none"
        >
          {isAnalyzing ? (
            <>
              <Loader2 size={20} className="animate-spin" />
              <span>Analysiere Themen...</span>
            </>
          ) : (
            <>
              <Sparkles size={20} className="animate-pulse" />
              <span>Themen-Analyse starten</span>
            </>
          )}
        </button>
      </div>

      {/* Progress & Dashboard Stats */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8 mb-10">
        
        {/* Progress Card */}
        <div className="lg:col-span-2 glass-card p-6 rounded-2xl flex flex-col justify-between">
          <div>
            <div className="flex justify-between items-center mb-4">
              <h3 className="text-lg font-bold text-slate-300">Prüfungsreife</h3>
              <span className={`text-base font-extrabold px-3 py-1 rounded-lg border ${getProgressColorClass(subject.progress)}`}>
                {subject.progress}% Bereit
              </span>
            </div>
            
            <p className="text-slate-400 text-sm mb-6">
              Dein Fortschritt wird gewichtet berechnet: Jedes grüne Thema bringt 100%, gelbe 50%, rote 0%.
            </p>
          </div>

          <div className="w-full bg-slate-950/60 rounded-full h-4 overflow-hidden border border-slate-900">
            <div
              className="h-full rounded-full transition-all duration-1000 ease-out"
              style={{ width: `${subject.progress}%` }}
            >
              <div className={`h-full w-full ${getProgressBarClass(subject.progress)}`} />
            </div>
          </div>
        </div>

        {/* Files Count Summary */}
        <div className="glass-card p-6 rounded-2xl flex flex-col justify-between">
          <h3 className="text-lg font-bold text-slate-300 mb-4">Materialien</h3>
          <div className="space-y-3">
            <div className="flex justify-between text-sm text-slate-400">
              <span className="flex items-center gap-1.5"><Layers size={16} className="text-blue-500/70" /> Vorlesungsfolien:</span>
              <span className="font-bold text-slate-200">{slidesFiles.length}</span>
            </div>
            <div className="flex justify-between text-sm text-slate-400">
              <span className="flex items-center gap-1.5"><ClipboardList size={16} className="text-indigo-500/70" /> Übungsaufgaben:</span>
              <span className="font-bold text-slate-200">{exercisesFiles.length}</span>
            </div>
            <div className="flex justify-between text-sm text-slate-400">
              <span className="flex items-center gap-1.5"><HelpCircle size={16} className="text-purple-500/70" /> Altklausuren:</span>
              <span className="font-bold text-slate-200">{examsFiles.length}</span>
            </div>
          </div>
          <button
            onClick={() => setActiveTab("files")}
            className="mt-4 text-xs font-semibold text-blue-400 hover:text-blue-300 text-left transition-colors"
          >
            Dateien verwalten &rarr;
          </button>
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="flex border-b border-slate-800 mb-8">
        <button
          onClick={() => setActiveTab("checklist")}
          className={`px-6 py-3 font-semibold text-base transition-colors border-b-2 ${
            activeTab === "checklist"
              ? "border-blue-500 text-blue-400"
              : "border-transparent text-slate-400 hover:text-slate-200"
          }`}
        >
          Klausurthemen ({subject.topics.length})
        </button>
        <button
          onClick={() => setActiveTab("todo")}
          className={`px-6 py-3 font-semibold text-base transition-colors border-b-2 ${
            activeTab === "todo"
              ? "border-blue-500 text-blue-400"
              : "border-transparent text-slate-400 hover:text-slate-200"
          }`}
        >
          Offene Aufgaben ({uncheckedTasks.length})
        </button>
        <button
          onClick={() => setActiveTab("files")}
          className={`px-6 py-3 font-semibold text-base transition-colors border-b-2 ${
            activeTab === "files"
              ? "border-blue-500 text-blue-400"
              : "border-transparent text-slate-400 hover:text-slate-200"
          }`}
        >
          Dateien ({subject.files.length})
        </button>
      </div>

      {/* ERROR Banner */}
      {error && (
        <div className="flex items-center gap-3 text-rose-400 bg-rose-500/10 border border-rose-500/20 p-4 rounded-xl mb-8">
          <AlertCircle size={20} className="shrink-0" />
          <p>{error}</p>
        </div>
      )}

      {/* CHECKLIST TAB */}
      {activeTab === "checklist" && (
        <div className="max-w-4xl mx-auto">
          {subject.topics.length === 0 ? (
            <div className="glass-card rounded-2xl p-12 text-center border border-dashed border-slate-800">
              <ClipboardList className="mx-auto text-slate-500 mb-4 animate-pulse-slow" size={48} />
              <h3 className="text-xl font-semibold text-slate-300">Keine Themen vorhanden</h3>
              <p className="text-slate-500 mt-2 max-w-sm mx-auto">
                {subject.files.length === 0
                  ? "Lade zuerst Vorlesungsfolien, Übungszettel oder Altklausuren hoch."
                  : "Klicke auf 'Themen-Analyse starten', um die Skripte von AI analysieren zu lassen."}
              </p>
              {subject.files.length > 0 && (
                <button
                  onClick={handleAnalyze}
                  className="mt-6 inline-flex items-center gap-2 bg-gradient-to-r from-violet-600 to-indigo-600 text-white px-5 py-2.5 rounded-xl font-semibold transition-all shadow-[0_0_15px_rgba(99,102,241,0.2)] hover:shadow-[0_0_20px_rgba(99,102,241,0.4)]"
                >
                  <Sparkles size={16} /> AI-Analyse starten
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 px-1">
                <p className="text-xs text-slate-500">
                  Tipp: Mit <span className="text-indigo-300 font-semibold">2×</span> neben einer Aufgabe aktivierst du direkt eine 2. Checkbox zum Wiederholen.
                </p>
                <button
                  type="button"
                  onClick={openRepeatDialog}
                  className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-slate-900/80 hover:bg-slate-800 border border-slate-800 hover:border-indigo-500/40 text-slate-200 text-xs font-semibold transition-all cursor-pointer"
                >
                  <SlidersHorizontal size={14} className="text-indigo-400" />
                  <span>Wiederholungen verwalten</span>
                  {multiRepeatCount > 0 && (
                    <span className="px-1.5 py-0.5 rounded-md bg-indigo-500/20 border border-indigo-500/30 text-indigo-300 text-[10px] font-bold">
                      {multiRepeatCount}
                    </span>
                  )}
                </button>
              </div>
              {subject.topics.map((topic) => {
                const isExpanded = expandedTopics[topic.id];
                return (
                  <div
                    key={topic.id}
                    className={`glass-card rounded-2xl border transition-all duration-500 overflow-hidden ${getTopicBorderGlow(topic.status)}`}
                  >
                    {/* Collapsed Header */}
                    <div 
                      onClick={() => toggleExpand(topic.id)}
                      className="p-6 flex items-center justify-between gap-4 cursor-pointer hover:bg-slate-900/10 transition-colors"
                    >
                      <div className="flex-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-3 mb-2">
                          <h4 className="text-xl font-bold text-slate-100 truncate">{topic.name}</h4>
                          <span className="text-[10px] font-bold uppercase tracking-wider bg-slate-800 text-slate-300 px-2.5 py-1 rounded-full shrink-0">
                            {topic.category}
                          </span>
                          <span className={`text-[10px] font-bold uppercase tracking-wider px-2.5 py-1 rounded-full shrink-0 ${
                            topic.difficulty === "HIGH" ? "bg-rose-950/30 text-rose-400 border border-rose-900/30" :
                            topic.difficulty === "MEDIUM" ? "bg-amber-950/30 text-amber-400 border border-amber-900/30" :
                            "bg-emerald-950/30 text-emerald-400 border border-emerald-900/30"
                          }`}>
                            {topic.difficulty}
                          </span>
                        </div>
                        <p className="text-slate-400 text-sm line-clamp-1">{topic.description}</p>
                      </div>

                      <div className="flex items-center gap-4 shrink-0" onClick={(e) => e.stopPropagation()}>
                        {/* Traffic Light Button Group */}
                        <div className="flex items-center gap-1 bg-slate-950/60 p-1 rounded-full border border-slate-900">
                          <button
                            onClick={() => handleToggleStatus(topic.id, "RED")}
                            disabled={isPending}
                            className={`w-7 h-7 rounded-full transition-all duration-300 flex items-center justify-center ${
                              topic.status === "RED"
                                ? "bg-rose-500 text-white shadow-[0_0_10px_rgba(239,68,68,0.5)] scale-110"
                                : "bg-transparent text-slate-600 hover:text-slate-400"
                            }`}
                            title="Noch nicht gelernt"
                          >
                            <span className={`w-3.5 h-3.5 rounded-full ${topic.status === "RED" ? "bg-white" : "bg-rose-600/50"}`} />
                          </button>

                          <button
                            onClick={() => handleToggleStatus(topic.id, "YELLOW")}
                            disabled={isPending}
                            className={`w-7 h-7 rounded-full transition-all duration-300 flex items-center justify-center ${
                              topic.status === "YELLOW"
                                ? "bg-amber-500 text-white shadow-[0_0_10px_rgba(245,158,11,0.5)] scale-110"
                                : "bg-transparent text-slate-600 hover:text-slate-400"
                            }`}
                            title="Teilweise gelernt"
                          >
                            <span className={`w-3.5 h-3.5 rounded-full ${topic.status === "YELLOW" ? "bg-white" : "bg-amber-600/50"}`} />
                          </button>

                          <button
                            onClick={() => handleToggleStatus(topic.id, "GREEN")}
                            disabled={isPending}
                            className={`w-7 h-7 rounded-full transition-all duration-300 flex items-center justify-center ${
                              topic.status === "GREEN"
                                ? "bg-emerald-500 text-white shadow-[0_0_10px_rgba(16,185,129,0.5)] scale-110"
                                : "bg-transparent text-slate-600 hover:text-slate-400"
                            }`}
                            title="Sicher gelernt"
                          >
                            <span className={`w-3.5 h-3.5 rounded-full ${topic.status === "GREEN" ? "bg-white" : "bg-emerald-600/50"}`} />
                          </button>
                        </div>

                        {/* Expand Icon */}
                        <button 
                          onClick={() => toggleExpand(topic.id)}
                          className="text-slate-400 hover:text-slate-200 p-1 rounded-lg hover:bg-slate-800/40 transition-colors"
                        >
                          {isExpanded ? <ChevronUp size={20} /> : <ChevronDown size={20} />}
                        </button>
                      </div>
                    </div>

                    {/* Expanded Content Details */}
                    {isExpanded && (
                      <div className="px-6 pb-6 pt-2 border-t border-slate-900 bg-slate-950/20 space-y-6 animate-fade-in">
                        
                        {/* Summary / Description */}
                        <div>
                          <h5 className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">Beschreibung</h5>
                          <p className="text-slate-300 text-sm leading-relaxed">{topic.description}</p>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                          {/* Subtopics column (Theory) */}
                          <div className="space-y-3">
                            <h5 className="text-xs font-semibold text-blue-400 uppercase tracking-wider flex items-center gap-1.5 border-b border-slate-900 pb-1.5">
                              <BookOpen size={14} /> Theorie & Folien
                            </h5>
                            {topic.subtopics.length === 0 ? (
                              <p className="text-xs text-slate-655 italic">Keine Unterthemen gelistet</p>
                            ) : (
                              <ul className="space-y-2.5">
                                {topic.subtopics.map((sub, idx) =>
                                  renderTaskRow(topic, "subtopic", sub, idx)
                                )}
                              </ul>
                            )}
                          </div>

                          {/* Exercises column */}
                          <div className="space-y-3">
                            <h5 className="text-xs font-semibold text-indigo-400 uppercase tracking-wider flex items-center gap-1.5 border-b border-slate-900 pb-1.5">
                              <ClipboardList size={14} /> Übungsaufgaben
                            </h5>
                            {topic.exercises.length === 0 ? (
                              <p className="text-xs text-slate-655 italic">Keine Übungsaufgaben gelistet</p>
                            ) : (
                              <ul className="space-y-2.5">
                                {topic.exercises.map((ex, idx) =>
                                  renderTaskRow(topic, "exercise", ex, idx)
                                )}
                              </ul>
                            )}
                          </div>

                          {/* Exams column */}
                          <div className="space-y-3">
                            <h5 className="text-xs font-semibold text-purple-400 uppercase tracking-wider flex items-center gap-1.5 border-b border-slate-900 pb-1.5">
                              <HelpCircle size={14} /> Klausurfragen
                            </h5>
                            {topic.exams.length === 0 ? (
                              <p className="text-xs text-slate-655 italic">Keine Klausuraufgaben gelistet</p>
                            ) : (
                              <ul className="space-y-2.5">
                                {topic.exams.map((exam, idx) =>
                                  renderTaskRow(topic, "exam", exam, idx)
                                )}
                              </ul>
                            )}
                          </div>
                        </div>

                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TODO TAB */}
      {activeTab === "todo" && (
        <div className="max-w-4xl mx-auto space-y-6">
          {topicsWithTodo.length === 0 ? (
            <div className="glass-card rounded-2xl p-12 text-center border border-dashed border-slate-800">
              <CheckCircle2 className="mx-auto text-emerald-500 mb-4 animate-pulse-slow" size={48} />
              <h3 className="text-xl font-semibold text-slate-300">Alle Aufgaben erledigt! 🎉</h3>
              <p className="text-slate-500 mt-2 max-w-sm mx-auto">
                Hervorragende Arbeit! Du hast alle Themen, Übungsaufgaben und Klausurfragen für dieses Fach durchgearbeitet.
              </p>
              {subject.topics.length > 0 && (
                <button
                  type="button"
                  onClick={openRepeatDialog}
                  className="mt-6 inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-800 hover:border-indigo-500/40 text-slate-200 text-xs font-semibold transition-all cursor-pointer"
                >
                  <Repeat size={14} className="text-indigo-400" />
                  <span>Wiederholungen (2× / 3×) verwalten</span>
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-6">
              <div className="glass-card p-4 rounded-xl flex flex-wrap items-center justify-between gap-3 border border-blue-500/10 bg-blue-500/5">
                <span className="text-sm text-slate-300">
                  Du hast noch <span className="font-bold text-blue-400">{uncheckedTasks.length}</span> offene Aufgaben.
                </span>
                <button
                  type="button"
                  onClick={openRepeatDialog}
                  className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-slate-900/90 hover:bg-slate-800 border border-slate-800 hover:border-indigo-500/40 text-slate-200 text-xs font-semibold transition-all cursor-pointer"
                >
                  <SlidersHorizontal size={13} className="text-indigo-400" />
                  <span>Wiederholungen verwalten</span>
                  {multiRepeatCount > 0 && (
                    <span className="px-1.5 py-0.5 rounded bg-indigo-500/20 border border-indigo-500/30 text-indigo-300 text-[10px] font-bold">
                      {multiRepeatCount}
                    </span>
                  )}
                </button>
              </div>
              
              {topicsWithTodo.map((topic) => (
                <div key={topic.id} className="glass-card rounded-2xl border border-slate-800/80 overflow-hidden animate-fade-in">
                  <div className="px-6 py-4 bg-slate-900/40 border-b border-slate-900 flex justify-between items-center">
                    <h4 className="font-semibold text-slate-200 text-sm">{topic.name}</h4>
                    <span className="text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded-full bg-slate-800 text-slate-400">
                      {topic.category}
                    </span>
                  </div>
                  
                  <div className="p-6 grid grid-cols-1 md:grid-cols-3 gap-6">
                    {/* Subtopics */}
                    {topic.subtopics.length > 0 && (
                      <div className="space-y-3">
                        <h5 className="text-xs font-semibold text-blue-400 uppercase tracking-wider flex items-center gap-1.5 border-b border-slate-900 pb-1.5">
                          <BookOpen size={14} /> Theorie & Folien
                        </h5>
                        <ul className="space-y-2.5">
                          {topic.subtopics.map((sub, idx) =>
                            renderTaskRow(topic, "subtopic", sub, idx)
                          )}
                        </ul>
                      </div>
                    )}
                    
                    {/* Exercises */}
                    {topic.exercises.length > 0 && (
                      <div className="space-y-3 col-span-1">
                        <h5 className="text-xs font-semibold text-indigo-400 uppercase tracking-wider flex items-center gap-1.5 border-b border-slate-900 pb-1.5">
                          <ClipboardList size={14} /> Übungsaufgaben
                        </h5>
                        <ul className="space-y-2.5">
                          {topic.exercises.map((ex, idx) =>
                            renderTaskRow(topic, "exercise", ex, idx)
                          )}
                        </ul>
                      </div>
                    )}
                    
                    {/* Exams */}
                    {topic.exams.length > 0 && (
                      <div className="space-y-3 col-span-1">
                        <h5 className="text-xs font-semibold text-purple-400 uppercase tracking-wider flex items-center gap-1.5 border-b border-slate-900 pb-1.5">
                          <HelpCircle size={14} /> Klausurfragen
                        </h5>
                        <ul className="space-y-2.5">
                          {topic.exams.map((exam, idx) =>
                            renderTaskRow(topic, "exam", exam, idx)
                          )}
                        </ul>
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* FILES TAB */}
      {activeTab === "files" && (
        <div className="space-y-6">
          {uploadFeedback && (
            <div
              role="status"
              aria-live="polite"
              className={`flex items-center justify-between gap-3 p-4 rounded-xl border text-sm ${
                uploadFeedback.kind === "success"
                  ? "text-emerald-300 bg-emerald-500/10 border-emerald-500/20"
                  : uploadFeedback.kind === "warning"
                  ? "text-amber-300 bg-amber-500/10 border-amber-500/20"
                  : "text-rose-400 bg-rose-500/10 border-rose-500/20"
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                {uploadFeedback.kind === "success" ? (
                  <CheckCircle2 size={18} className="shrink-0" />
                ) : (
                  <AlertCircle size={18} className="shrink-0" />
                )}
                <p className="leading-snug">{uploadFeedback.message}</p>
              </div>
              <button
                type="button"
                onClick={() => setUploadFeedback(null)}
                className="p-1 rounded-lg hover:bg-white/5 transition-colors shrink-0 cursor-pointer"
                aria-label="Meldung schließen"
              >
                <X size={16} />
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
            {/* Loop over file types to create upload panels */}
            {(["SLIDES", "EXERCISES", "EXAMS"] as const).map((fileType) => {
              const label = CATEGORY_LABELS[fileType];
              const files = fileType === "SLIDES" ? slidesFiles : fileType === "EXERCISES" ? exercisesFiles : examsFiles;
              const fileInputId = `file-input-${fileType}`;
              const folderInputId = `folder-input-${fileType}`;
              const isUploadingThis = uploadingType === fileType;
              const isAnyUploading = uploadingType !== null;
              const isDragOver = dragOverType === fileType;
              const activeProgress = uploadProgress?.type === fileType ? uploadProgress : null;

              return (
                <div
                  key={fileType}
                  onDragOver={(e) => handleDragOver(e, fileType)}
                  onDragLeave={(e) => handleDragLeave(e, fileType)}
                  onDrop={(e) => handleDrop(e, fileType)}
                  className={`glass-card rounded-2xl p-6 flex flex-col justify-between relative transition-all ${
                    isDragOver
                      ? "!border-blue-500 ring-2 ring-blue-500/30 bg-blue-950/20"
                      : ""
                  }`}
                >
                  {isDragOver && (
                    <div className="pointer-events-none absolute inset-2 z-10 rounded-xl border-2 border-dashed border-blue-400/80 bg-slate-950/85 backdrop-blur-xs flex flex-col items-center justify-center gap-2 text-center p-4">
                      <FolderUp size={32} className="text-blue-400" />
                      <span className="text-sm font-semibold text-blue-200">
                        Dateien oder Ordner hier ablegen
                      </span>
                      <span className="text-xs text-slate-400">
                        PDF, TXT oder MD (auch Unterordner)
                      </span>
                    </div>
                  )}

                  <div>
                    <h3 className="text-lg font-bold text-slate-200 mb-2">{label}</h3>
                    <p className="text-sm text-slate-500 mb-6">
                      Upload mehrere PDFs, Skripte, Textdokumente oder ganze Ordner (auch per Drag &amp; Drop).
                    </p>
                    
                    {/* File List */}
                    {files.length === 0 ? (
                      <div className="text-center py-8 bg-slate-950/30 rounded-xl border border-dashed border-slate-900 mb-6 px-4">
                        <FileText className="mx-auto text-slate-600 mb-2" size={24} />
                        <span className="text-xs text-slate-500 block">Keine Dateien hochgeladen</span>
                        <span className="text-[11px] text-slate-600 mt-1 block">
                          Dateien oder Ordner hierher ziehen
                        </span>
                      </div>
                    ) : (
                      <div className="space-y-2 mb-6 max-h-[220px] overflow-y-auto pr-1">
                        {files.map((file) => (
                          <div
                            key={file.id}
                            className="flex items-center justify-between p-2.5 bg-slate-950/50 border border-slate-900 rounded-lg text-sm"
                          >
                            <div className="flex items-center gap-2 overflow-hidden mr-2">
                              <FileText size={16} className="text-blue-500/70 shrink-0" />
                              <span className="text-slate-300 truncate" title={file.name}>
                                {file.name}
                              </span>
                            </div>
                            <button
                              type="button"
                              onClick={() => handleDeleteFile(file.id, file.name)}
                              disabled={deletingFileId === file.id}
                              className="text-slate-600 hover:text-rose-400 p-1 hover:bg-slate-900 rounded transition-colors shrink-0 cursor-pointer"
                              title="Datei löschen"
                            >
                              {deletingFileId === file.id ? (
                                <Loader2 size={14} className="animate-spin text-rose-400" />
                              ) : (
                                <Trash2 size={14} />
                              )}
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Upload Controls */}
                  <div className="flex flex-col gap-2.5">
                    {activeProgress && (
                      <div role="status" aria-live="polite" className="space-y-1.5 mb-1">
                        <div className="flex items-center justify-between text-[11px] text-slate-400 gap-2">
                          <span className="truncate" title={activeProgress.currentName}>
                            Lade {activeProgress.currentName}...
                          </span>
                          <span className="font-semibold text-blue-400 shrink-0">
                            {activeProgress.completed}/{activeProgress.total}
                          </span>
                        </div>
                        <progress
                          value={activeProgress.completed}
                          max={activeProgress.total}
                          aria-label={`Upload-Fortschritt für ${label}`}
                          className="w-full h-1.5 rounded-full overflow-hidden accent-blue-500 [&::-webkit-progress-bar]:bg-slate-900 [&::-webkit-progress-value]:bg-blue-500 [&::-moz-progress-bar]:bg-blue-500"
                        />
                      </div>
                    )}

                    <div className="grid grid-cols-2 gap-2">
                      <label
                        htmlFor={fileInputId}
                        title="Eine oder mehrere Dateien auswählen"
                        className={`flex items-center justify-center gap-1.5 bg-slate-900 hover:bg-slate-800/80 border border-slate-800 hover:border-slate-700 text-slate-300 font-semibold py-3 px-2 rounded-xl transition-all duration-300 shadow-[0_4px_12px_rgba(0,0,0,0.1)] text-xs text-center focus-within:ring-2 focus-within:ring-blue-500 ${
                          isAnyUploading
                            ? "opacity-50 pointer-events-none"
                            : "cursor-pointer hover:-translate-y-0.5"
                        }`}
                      >
                        <input
                          type="file"
                          id={fileInputId}
                          multiple
                          onChange={(e) => handleFileUpload(e, fileType, false)}
                          className="sr-only"
                          disabled={isAnyUploading}
                          accept=".pdf,.txt,.md"
                        />
                        {isUploadingThis ? (
                          <>
                            <Loader2 size={13} className="animate-spin text-blue-500 shrink-0" />
                            <span>
                              {activeProgress
                                ? `${activeProgress.completed}/${activeProgress.total}`
                                : "Lade..."}
                            </span>
                          </>
                        ) : (
                          <>
                            <Upload size={13} className="shrink-0" />
                            <span>Dateien</span>
                          </>
                        )}
                      </label>

                      <label
                        htmlFor={folderInputId}
                        title="Ganzen Ordner inkl. Unterordner hochladen"
                        className={`flex items-center justify-center gap-1.5 bg-slate-900 hover:bg-slate-800/80 border border-slate-800 hover:border-slate-700 text-slate-300 font-semibold py-3 px-2 rounded-xl transition-all duration-300 shadow-[0_4px_12px_rgba(0,0,0,0.1)] text-xs text-center focus-within:ring-2 focus-within:ring-blue-500 ${
                          isAnyUploading
                            ? "opacity-50 pointer-events-none"
                            : "cursor-pointer hover:-translate-y-0.5"
                        }`}
                      >
                        <input
                          type="file"
                          id={folderInputId}
                          multiple
                          {...({ webkitdirectory: "", directory: "" } as React.InputHTMLAttributes<HTMLInputElement>)}
                          onChange={(e) => handleFileUpload(e, fileType, true)}
                          className="sr-only"
                          disabled={isAnyUploading}
                        />
                        <FolderUp size={13} className="shrink-0 text-blue-400/90" />
                        <span>Ordner</span>
                      </label>
                    </div>

                    {session?.accessToken && (
                      <button
                        type="button"
                        onClick={() => handleGoogleDrivePicker(fileType)}
                        disabled={isAnyUploading}
                        className="w-full flex items-center justify-center gap-1.5 bg-gradient-to-r from-emerald-600/5 to-blue-600/5 hover:from-emerald-600/15 hover:to-blue-600/15 border border-emerald-500/20 hover:border-emerald-500/30 text-slate-300 font-semibold py-2.5 rounded-xl transition-all duration-300 shadow-[0_4px_12px_rgba(0,0,0,0.05)] hover:-translate-y-0.5 text-xs cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed disabled:transform-none"
                      >
                        {isUploadingThis ? (
                          <Loader2 size={13} className="animate-spin text-emerald-500" />
                        ) : (
                          <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 87.3 78" fill="none">
                            <path d="M57.3 51.3L87.3 0H56.5L26.5 51.3h30.8z" fill="#FFC107"/>
                            <path d="M30.8 78L0 26.7l15.4-26.7 30.8 53.4H30.8z" fill="#139556"/>
                            <path d="M56.5 51.3L30.8 78h56.5l-30.8-26.7z" fill="#1A73E8"/>
                          </svg>
                        )}
                        <span>Aus Drive (Mehrfachauswahl)</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* QUICK REPEAT TOAST RIGHT AFTER CHECKING OFF */}
      {recentCheckToast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-5 right-5 z-40 max-w-md w-[calc(100vw-2.5rem)] glass-panel rounded-2xl border border-indigo-500/30 bg-slate-950/95 p-4 shadow-[0_18px_45px_rgba(0,0,0,0.6)] animate-slide-up"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5 min-w-0">
              <CheckCircle2 size={18} className="text-emerald-400 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <p className="text-xs font-semibold text-slate-100 truncate" title={recentCheckToast.itemName}>
                  {recentCheckToast.itemName}
                </p>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Abgehakt ({recentCheckToast.newProgress}/{recentCheckToast.target}) – möchtest du die Aufgabe nochmal üben?
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setRecentCheckToast(null)}
              className="p-1 rounded-lg text-slate-500 hover:text-slate-200 hover:bg-slate-800/60 transition-colors cursor-pointer shrink-0"
              aria-label="Hinweis schließen"
            >
              <X size={14} />
            </button>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleActivateNextCheckboxFromToast}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-all cursor-pointer shadow-[0_0_12px_rgba(99,102,241,0.3)]"
            >
              <RotateCcw size={12} />
              <span>{recentCheckToast.target + 1}. Checkbox aktivieren</span>
            </button>
            <button
              type="button"
              onClick={handleUndoFromToast}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 text-xs font-medium transition-colors cursor-pointer"
            >
              <Undo2 size={12} />
              <span>Rückgängig</span>
            </button>
          </div>
        </div>
      )}

      {/* REPETITION MANAGEMENT MODAL (native <dialog> per Modern Web Guidance) */}
      <dialog
        ref={repeatDialogRef}
        aria-labelledby={repeatDialogTitleId}
        {...({ closedby: "any" } as React.DialogHTMLAttributes<HTMLDialogElement>)}
        className="m-auto w-[min(48rem,calc(100vw-2rem))] max-h-[85vh] rounded-3xl border border-slate-800 bg-[#0c1220] text-slate-100 shadow-[0_25px_70px_rgba(0,0,0,0.75)] p-0 overflow-hidden"
      >
        <div className="flex flex-col max-h-[85vh]">
          {/* Header */}
          <div className="px-6 py-5 border-b border-slate-800/80 flex items-start justify-between gap-4 bg-slate-950/50">
            <div>
              <h1 id={repeatDialogTitleId} className="text-lg font-bold text-slate-100 flex items-center gap-2">
                <Repeat size={18} className="text-indigo-400" />
                <span>Aufgaben &amp; Wiederholungen verwalten</span>
              </h1>
              <p className="text-xs text-slate-400 mt-1">
                Lege fest, welche Übungsaufgaben, Klausurfragen oder Themen du 2× oder 3× bearbeiten möchtest. Jede Wiederholung erzeugt eine eigene Checkbox.
              </p>
            </div>
            <form method="dialog">
              <button
                type="submit"
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800/70 transition-colors cursor-pointer"
                aria-label="Dialog schließen"
              >
                <X size={18} />
              </button>
            </form>
          </div>

          {/* Bulk actions & filters */}
          <div className="px-6 py-4 border-b border-slate-800/60 space-y-3 bg-slate-950/30">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mr-1">
                Schnellauswahl:
              </span>
              <button
                type="button"
                onClick={() => setBulkTaskTargets("exercise", 2)}
                className="px-2.5 py-1.5 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/30 text-indigo-300 text-xs font-semibold transition-colors cursor-pointer"
              >
                Alle Übungsaufgaben 2×
              </button>
              <button
                type="button"
                onClick={() => setBulkTaskTargets("exam", 2)}
                className="px-2.5 py-1.5 rounded-lg bg-purple-500/15 hover:bg-purple-500/25 border border-purple-500/30 text-purple-300 text-xs font-semibold transition-colors cursor-pointer"
              >
                Alle Klausurfragen 2×
              </button>
              <button
                type="button"
                onClick={() => setBulkTaskTargets("all", 1)}
                className="px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-400 hover:text-slate-200 text-xs font-semibold transition-colors cursor-pointer"
              >
                Alle auf 1× zurücksetzen
              </button>
            </div>

            <div className="flex flex-col sm:flex-row gap-3">
              {/* Category Filter */}
              <div className="flex items-center gap-1 p-1 rounded-xl bg-slate-950/70 border border-slate-800/80 shrink-0">
                {(
                  [
                    { id: "exercise", label: "Übungen" },
                    { id: "exam", label: "Klausuren" },
                    { id: "subtopic", label: "Theorie" },
                    { id: "all", label: "Alle" },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setRepeatFilter(tab.id)}
                    className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                      repeatFilter === tab.id
                        ? "bg-indigo-600 text-white"
                        : "text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              {/* Search */}
              <div className="relative flex-1">
                <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 pointer-events-none" />
                <input
                  type="search"
                  value={repeatSearch}
                  onChange={(e) => setRepeatSearch(e.target.value)}
                  placeholder="Nach Aufgabe oder Thema suchen..."
                  aria-label="Nach Aufgabe oder Thema suchen"
                  className="w-full pl-9 pr-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-indigo-500/60"
                />
              </div>
            </div>
          </div>

          {/* Task list */}
          <div className="flex-1 overflow-y-auto px-6 py-4 space-y-5">
            {(() => {
              const query = repeatSearch.trim().toLowerCase();
              const grouped = subject.topics
                .map((topic) => {
                  const items: {
                    key: string;
                    type: TaskItemType;
                    typeLabel: string;
                    name: string;
                    details: string;
                  }[] = [];

                  if (repeatFilter === "all" || repeatFilter === "exercise") {
                    topic.exercises.forEach((ex) =>
                      items.push({
                        key: getTaskKey(topic.id, "exercise", ex.name),
                        type: "exercise",
                        typeLabel: "Übung",
                        name: ex.name,
                        details: ex.details,
                      })
                    );
                  }
                  if (repeatFilter === "all" || repeatFilter === "exam") {
                    topic.exams.forEach((exam) =>
                      items.push({
                        key: getTaskKey(topic.id, "exam", exam.name),
                        type: "exam",
                        typeLabel: "Klausur",
                        name: exam.name,
                        details: exam.details,
                      })
                    );
                  }
                  if (repeatFilter === "all" || repeatFilter === "subtopic") {
                    topic.subtopics.forEach((sub) =>
                      items.push({
                        key: getTaskKey(topic.id, "subtopic", sub.name),
                        type: "subtopic",
                        typeLabel: "Theorie",
                        name: sub.name,
                        details: sub.details,
                      })
                    );
                  }

                  const filteredItems = query
                    ? items.filter(
                        (it) =>
                          it.name.toLowerCase().includes(query) ||
                          it.details.toLowerCase().includes(query) ||
                          topic.name.toLowerCase().includes(query)
                      )
                    : items;

                  return { topic, items: filteredItems };
                })
                .filter((g) => g.items.length > 0);

              if (grouped.length === 0) {
                return (
                  <div className="text-center py-10 text-xs text-slate-500">
                    Keine passenden Aufgaben gefunden.
                  </div>
                );
              }

              return grouped.map(({ topic, items }) => (
                <div key={topic.id} className="space-y-2">
                  <h2 className="text-xs font-bold uppercase tracking-wider text-slate-400 flex items-center justify-between border-b border-slate-800/80 pb-1.5">
                    <span className="truncate">{topic.name}</span>
                    <span className="text-[10px] font-medium text-slate-500 shrink-0 ml-2">
                      {items.length} {items.length === 1 ? "Aufgabe" : "Aufgaben"}
                    </span>
                  </h2>
                  <div className="space-y-1.5">
                    {items.map((item) => {
                      const target = getTaskTarget(item.key);
                      const progress = getTaskProgress(item.key);
                      return (
                        <div
                          key={item.key}
                          className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl bg-slate-950/60 border border-slate-800/70"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`text-[9px] font-bold uppercase px-1.5 py-0.5 rounded border ${
                                  item.type === "exercise"
                                    ? "bg-indigo-500/10 border-indigo-500/20 text-indigo-300"
                                    : item.type === "exam"
                                    ? "bg-purple-500/10 border-purple-500/20 text-purple-300"
                                    : "bg-blue-500/10 border-blue-500/20 text-blue-300"
                                }`}
                              >
                                {item.typeLabel}
                              </span>
                              <span className="text-xs font-medium text-slate-200 truncate">
                                {item.name}
                              </span>
                              <span className="text-[10px] text-slate-500">
                                ({progress}/{target})
                              </span>
                            </div>
                            {item.details && (
                              <p className="text-[10px] text-slate-500 truncate mt-0.5">
                                {item.details}
                              </p>
                            )}
                          </div>

                          {/* 1x / 2x / 3x Selector */}
                          <div
                            className="flex items-center gap-1 p-0.5 rounded-lg bg-slate-900 border border-slate-800 shrink-0"
                            role="group"
                            aria-label={`Wiederholungen für ${item.name}`}
                          >
                            {([1, 2, 3] as const).map((count) => (
                              <button
                                key={count}
                                type="button"
                                aria-pressed={target === count}
                                onClick={() => setTaskTargetCount(item.key, count)}
                                className={`px-2 py-1 rounded-md text-[11px] font-bold transition-all cursor-pointer ${
                                  target === count
                                    ? count === 1
                                      ? "bg-slate-700 text-slate-100"
                                      : "bg-indigo-600 text-white shadow-[0_0_10px_rgba(99,102,241,0.35)]"
                                    : "text-slate-500 hover:text-slate-200"
                                }`}
                              >
                                {count}×
                              </button>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ));
            })()}
          </div>

          {/* Footer */}
          <div className="px-6 py-4 border-t border-slate-800/80 bg-slate-950/60 flex items-center justify-between gap-4">
            <span className="text-xs text-slate-400">
              <strong className="text-indigo-300">{multiRepeatCount}</strong>{" "}
              {multiRepeatCount === 1 ? "Aufgabe" : "Aufgaben"} auf Mehrfach-Wiederholung
            </span>
            <form method="dialog">
              <button
                type="submit"
                autoFocus
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-colors cursor-pointer"
              >
                Fertig
              </button>
            </form>
          </div>
        </div>
      </dialog>

      {/* ANALYSIS PIPELINE */}
      {isAnalyzing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/90 backdrop-blur-md animate-fade-in">
          <div className="w-full max-w-lg glass-panel p-8 md:p-10 rounded-3xl border border-slate-800 text-center animate-slide-up">
            <div className="relative w-24 h-24 mx-auto mb-8">
              {/* Outer pulsing glow */}
              <div className="absolute inset-0 bg-indigo-500/20 rounded-full animate-ping" />
              {/* Spinning Loader */}
              <div className="absolute inset-0 border-4 border-indigo-500/10 border-t-indigo-500 rounded-full animate-spin" />
              {/* Inner Icon */}
              <div className="absolute inset-0 flex items-center justify-center">
                <Sparkles size={32} className="text-indigo-400 animate-pulse" />
              </div>
            </div>

            <h3 className="text-2xl font-bold text-slate-100 mb-2">AI-Klausuranalyse läuft</h3>
            <p className="text-slate-400 text-sm mb-8 text-center px-4">
              Das System extrahiert den Text aus deinen Dateien und konsolidiert die Themen mit Google Gemini...
            </p>

            {/* Stepper showing Agent progress */}
            <div className="space-y-4 text-left max-w-xs mx-auto">
              <div className="flex items-center gap-3">
                <div className={`w-6 h-6 rounded-full flex items-center justify-center border text-xs font-bold transition-all ${
                  analysisStep > 1 ? "bg-emerald-500 border-emerald-500 text-white" :
                  analysisStep === 1 ? "bg-indigo-500 border-indigo-500 text-white animate-pulse" :
                  "border-slate-800 text-slate-600 bg-slate-950"
                }`}>
                  {analysisStep > 1 ? "✓" : "1"}
                </div>
                <span className={`text-sm font-semibold transition-colors ${analysisStep === 1 ? "text-indigo-400" : analysisStep > 1 ? "text-slate-300" : "text-slate-600"}`}>
                  Text aus Dateien extrahieren
                </span>
              </div>

              <div className="flex items-center gap-3">
                <div className={`w-6 h-6 rounded-full flex items-center justify-center border text-xs font-bold transition-all ${
                  analysisStep > 2 ? "bg-emerald-500 border-emerald-500 text-white" :
                  analysisStep === 2 ? "bg-indigo-500 border-indigo-500 text-white animate-pulse" :
                  "border-slate-800 text-slate-600 bg-slate-950"
                }`}>
                  {analysisStep > 2 ? "✓" : "2"}
                </div>
                <span className={`text-sm font-semibold transition-colors ${analysisStep === 2 ? "text-indigo-400" : analysisStep > 2 ? "text-slate-300" : "text-slate-600"}`}>
                  Dokumente verarbeiten
                </span>
              </div>

              <div className="flex items-center gap-3">
                <div className={`w-6 h-6 rounded-full flex items-center justify-center border text-xs font-bold transition-all ${
                  analysisStep > 3 ? "bg-emerald-500 border-emerald-500 text-white" :
                  analysisStep === 3 ? "bg-indigo-500 border-indigo-500 text-white animate-pulse" :
                  "border-slate-800 text-slate-600 bg-slate-950"
                }`}>
                  {analysisStep > 3 ? "✓" : "3"}
                </div>
                <span className={`text-sm font-semibold transition-colors ${analysisStep === 3 ? "text-indigo-400" : analysisStep > 3 ? "text-slate-300" : "text-slate-600"}`}>
                  AI-Analyse vorbereiten
                </span>
              </div>

              <div className="flex items-center gap-3">
                <div className={`w-6 h-6 rounded-full flex items-center justify-center border text-xs font-bold transition-all ${
                  analysisStep > 4 ? "bg-emerald-500 border-emerald-500 text-white" :
                  analysisStep === 4 ? "bg-indigo-500 border-indigo-500 text-white animate-pulse" :
                  "border-slate-800 text-slate-600 bg-slate-950"
                }`}>
                  {analysisStep > 4 ? "✓" : "4"}
                </div>
                <span className={`text-sm font-semibold transition-colors ${analysisStep === 4 ? "text-indigo-400" : "text-slate-650"}`}>
                  Themen & Aufgaben konsolidieren
                </span>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
