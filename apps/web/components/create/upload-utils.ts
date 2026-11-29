import { signUpload } from "@/lib/api";
import { isFixtureMode } from "@/lib/env";
import type {
  AllowedUploadMime,
  UploadKind,
  UploadSignResponse,
} from "@/lib/types";

export const MAX_UPLOADS_PER_LESSON = 10;
export const MAX_PROMPT_LENGTH = 4000;

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_PDF_BYTES = 20 * 1024 * 1024; // 20 MB
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024; // 25 MB

export const ALLOWED_MIME_TO_KIND: Record<AllowedUploadMime, UploadKind> = {
  "image/png": "image",
  "image/jpeg": "image",
  "image/webp": "image",
  "application/pdf": "pdf",
  "audio/mpeg": "audio",
  "audio/mp3": "audio",
  "audio/wav": "audio",
  "audio/x-wav": "audio",
  "audio/webm": "audio",
  "audio/ogg": "audio",
};

const EXTENSION_TO_MIME: Record<string, AllowedUploadMime> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".webm": "audio/webm",
  ".ogg": "audio/ogg",
};

export const KIND_MAX_BYTES: Record<UploadKind, number> = {
  image: MAX_IMAGE_BYTES,
  pdf: MAX_PDF_BYTES,
  audio: MAX_AUDIO_BYTES,
};

export const KIND_LIMIT_LABELS: Record<UploadKind, string> = {
  image: "10 MB",
  pdf: "20 MB",
  audio: "25 MB",
};

export type AttachmentStatus = "uploading" | "ready" | "error";

export interface UploadAttachment {
  localId: string;
  name: string;
  mime: AllowedUploadMime;
  kind: UploadKind;
  bytes: number;
  previewUrl: string | null;
  status: AttachmentStatus;
  uploadId?: string;
  path?: string;
  error?: string;
}

export type FileValidationResult =
  | {
      ok: true;
      mime: AllowedUploadMime;
      kind: UploadKind;
    }
  | {
      ok: false;
      error: string;
    };

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

export function resolveFileMime(file: File): string {
  const baseMime = (file.type || "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (baseMime) {
    return baseMime;
  }
  const dotIdx = file.name.lastIndexOf(".");
  if (dotIdx === -1) return "";
  const ext = file.name.slice(dotIdx).toLowerCase();
  return EXTENSION_TO_MIME[ext] ?? "";
}

function isAllowedUploadMime(mime: string): mime is AllowedUploadMime {
  return Object.prototype.hasOwnProperty.call(ALLOWED_MIME_TO_KIND, mime);
}

export function getFileAcceptAttribute(allowAudio: boolean): string {
  const mimes = (Object.keys(ALLOWED_MIME_TO_KIND) as AllowedUploadMime[]).filter(
    (mime) => allowAudio || ALLOWED_MIME_TO_KIND[mime] !== "audio"
  );
  return mimes.join(",");
}

export function getUploadLimitsSummary(allowAudio: boolean): string {
  return allowAudio
    ? "PNG, JPG, WebP (≤10 MB) · PDF (≤20 MB) · Audio MP3/WAV/WebM/OGG (≤25 MB)"
    : "PNG, JPG, WebP (≤10 MB) · PDF (≤20 MB)";
}

export function sanitizeFilenameForSign(rawName: string): string {
  const cleaned = rawName.replace(/\p{Cc}/gu, "").trim() || "upload";
  if (cleaned.length <= 255) return cleaned;
  return cleaned.slice(cleaned.length - 255);
}

export function validateUploadFile(
  file: File,
  options: { allowAudio: boolean; currentCount: number }
): FileValidationResult {
  const displayName = file.name.replace(/\p{Cc}/gu, "").trim() || "File";
  const limitsSummary = getUploadLimitsSummary(options.allowAudio);

  if (options.currentCount >= MAX_UPLOADS_PER_LESSON) {
    return {
      ok: false,
      error: `${displayName}: You can attach up to ${MAX_UPLOADS_PER_LESSON} files per lesson (${limitsSummary}).`,
    };
  }

  if (file.size <= 0) {
    return {
      ok: false,
      error: `${displayName}: File is empty (0 B). Choose a non-empty file (${limitsSummary}).`,
    };
  }

  const resolvedMime = resolveFileMime(file);
  if (!isAllowedUploadMime(resolvedMime)) {
    return {
      ok: false,
      error: `${displayName}: Unsupported file format. Allowed: ${limitsSummary}.`,
    };
  }

  const kind = ALLOWED_MIME_TO_KIND[resolvedMime];
  if (kind === "audio" && !options.allowAudio) {
    return {
      ok: false,
      error: `${displayName}: Voice and audio uploads are currently disabled. Allowed: ${getUploadLimitsSummary(false)}.`,
    };
  }

  const maxBytes = KIND_MAX_BYTES[kind];
  if (file.size > maxBytes) {
    return {
      ok: false,
      error: `${displayName} (${formatBytes(file.size)}) exceeds the ${KIND_LIMIT_LABELS[kind]} limit for ${kind === "pdf" ? "PDF" : kind} files (${limitsSummary}).`,
    };
  }

  return {
    ok: true,
    mime: resolvedMime,
    kind,
  };
}

export async function uploadFileWithSignedUrl(
  file: File,
  mime: AllowedUploadMime,
  signal?: AbortSignal
): Promise<UploadSignResponse> {
  const filename = sanitizeFilenameForSign(file.name);
  const signed = await signUpload({
    filename,
    mime,
    bytes: file.size,
  });

  const shouldPutToRemote =
    !isFixtureMode() || /^https?:\/\//i.test(signed.signed_url);

  if (shouldPutToRemote) {
    const putResponse = await fetch(signed.signed_url, {
      method: "PUT",
      headers: {
        "Content-Type": mime,
      },
      body: file,
      signal,
    });

    if (!putResponse.ok) {
      throw new Error(
        `Storage upload failed (${putResponse.status}). Remove the file or try again.`
      );
    }
  }

  return signed;
}

export function resolveSubmissionPrompt(
  prompt: string,
  readyUploadNames: string[],
  defaultPrompt: string
): string {
  const trimmed = prompt.trim();
  if (trimmed) {
    return trimmed.slice(0, MAX_PROMPT_LENGTH);
  }
  if (readyUploadNames.length > 0) {
    return "Explain the uploaded study material";
  }
  return defaultPrompt;
}
