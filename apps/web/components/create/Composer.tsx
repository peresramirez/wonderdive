"use client";

import { useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { createPortal } from "react-dom";
import { ApiClientError, createLesson } from "@/lib/api";
import { isFixtureMode } from "@/lib/env";
import { useFlags } from "@/lib/flags";
import type { Audience, VisualStyle } from "@/lib/types";
import {
  LANGUAGE_OPTIONS,
  normalizeLanguageTag,
  persistSelectedLanguage,
  readInitialLanguage,
  type SupportedLanguage,
} from "./language-utils";
import { LeafMark } from "./LeafMark";
import {
  getFileAcceptAttribute,
  getUploadLimitsSummary,
  MAX_PROMPT_LENGTH,
  resolveSubmissionPrompt,
  uploadFileWithSignedUrl,
  validateUploadFile,
  type UploadAttachment,
} from "./upload-utils";
import { UploadTray } from "./UploadTray";

export { LANGUAGE_OPTIONS, normalizeLanguageTag, type SupportedLanguage };
export type ComposerVariant = "inline" | "modal";

export interface ComposerCreatedLesson {
  lessonId: string;
  prompt: string;
  audience: Audience;
  style: VisualStyle;
  language: SupportedLanguage;
}

export interface ComposerDraft {
  prompt: string;
  audience: Audience;
  style: VisualStyle;
  language: SupportedLanguage;
}

export interface ComposerProps {
  /** `"inline"` renders the Field Guide sheet on `/dashboard`; `"modal"` renders the minimalist Field Guide modal dialog. */
  variant?: ComposerVariant;
  /** Required when `variant="modal"`. Controls whether the modal is visible. */
  open?: boolean;
  /** Called when the user dismisses the modal via Escape, backdrop click, or the close button. */
  onClose?: () => void;
  /** Optional callback invoked whenever draft fields change (useful to keep hero input synced on modal close). */
  onDraftChange?: (draft: ComposerDraft) => void;
  className?: string;
  initialTopic?: string;
  initialAudience?: Audience;
  initialStyle?: VisualStyle;
  initialLanguage?: string;
  onLessonCreated?: (created: ComposerCreatedLesson) => void;
}

export function sanitizeTopicPrefill(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .replace(/\p{Cc}/gu, (c) => (c === "\n" ? "\n" : ""))
    .trim()
    .slice(0, MAX_PROMPT_LENGTH);
}

function sanitizeDraftTopic(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .replace(/\p{Cc}/gu, (c) => (c === "\n" ? "\n" : ""))
    .slice(0, MAX_PROMPT_LENGTH);
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as HTMLElement;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  if (el.isContentEditable) {
    return true;
  }
  if (typeof el.getAttribute === "function") {
    const ce = el.getAttribute("contenteditable");
    if (ce === "" || ce === "true" || ce === "plaintext-only") {
      return true;
    }
  }
  if (typeof el.closest === "function") {
    if (
      el.closest(
        'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]'
      )
    ) {
      return true;
    }
  }
  return false;
}

export const normalizeLanguage = normalizeLanguageTag;

export const EXAMPLE_CHIPS = [
  "How does the heart pump blood?",
  "Photosynthesis",
  "How do bike gears work?",
] as const;

export const AUDIENCE_OPTIONS: ReadonlyArray<{
  value: Audience;
  label: string;
  hint: string;
}> = [
  { value: "kid", label: "Kid", hint: "Playful tone · push-to-talk" },
  { value: "teen", label: "Teen", hint: "Default · sharp & exam-ready" },
  { value: "adult", label: "Adult", hint: "Technical depth" },
];

type ActivePopover = "settings" | "language" | null;

function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      'button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])'
    )
  );
}

function trapTabWithin(
  event: KeyboardEvent<HTMLElement>,
  container: HTMLElement | null
) {
  if (event.key !== "Tab" || !container) return;
  const focusable = getFocusableElements(container);
  if (focusable.length === 0) return;

  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement as HTMLElement | null;

  if (event.shiftKey) {
    if (!active || active === first || !container.contains(active)) {
      event.preventDefault();
      last?.focus();
    }
  } else if (!active || active === last || !container.contains(active)) {
    event.preventDefault();
    first?.focus();
  }
}

export function Composer({
  variant = "inline",
  open = true,
  onClose,
  onDraftChange,
  className = "",
  initialTopic,
  initialAudience,
  initialStyle,
  initialLanguage,
  onLessonCreated,
}: ComposerProps) {
  const router = useRouter();
  const { flags } = useFlags();
  const topicInputId = useId();
  const fileInputId = useId();
  const settingsPopoverId = useId();
  const languageMenuId = useId();

  const isModal = variant === "modal";

  const [prompt, setPrompt] = useState<string>(() => {
    if (initialTopic !== undefined) {
      return isModal
        ? sanitizeDraftTopic(initialTopic)
        : sanitizeTopicPrefill(initialTopic);
    }
    if (!isModal && typeof window !== "undefined") {
      return sanitizeTopicPrefill(
        new URLSearchParams(window.location.search).get("topic")
      );
    }
    return "";
  });

  const [audience, setAudience] = useState<Audience>(() => {
    if (initialAudience) return initialAudience;
    if (!isModal && typeof window !== "undefined") {
      const q = new URLSearchParams(window.location.search).get("audience");
      if (q === "kid" || q === "teen" || q === "adult") return q;
    }
    return "teen";
  });

  const [style, setStyle] = useState<VisualStyle>(() => {
    if (initialStyle) return initialStyle;
    if (!isModal && typeof window !== "undefined") {
      const q = new URLSearchParams(window.location.search).get("style");
      if (q === "cutout" || q === "photo" || q === "clips") return q;
    }
    return "cutout";
  });

  const [language, setLanguage] = useState<SupportedLanguage>(() => {
    const fromProp = normalizeLanguage(initialLanguage);
    if (fromProp) return fromProp;
    if (!isModal && typeof window !== "undefined") {
      const fromQuery = normalizeLanguage(
        new URLSearchParams(window.location.search).get("language")
      );
      if (fromQuery) return fromQuery;
    }
    return "en";
  });

  const [activePopover, setActivePopover] = useState<ActivePopover>(null);
  const wasOpenRef = useRef<boolean>(isModal ? Boolean(open) : true);
  const lastEmittedPromptRef = useRef<string | null>(null);
  const prevInitialTopicRef = useRef<string | undefined>(initialTopic);

  // Sync initial props into state when modal opens or external props change,
  // without re-trimming spaces echoed back from onDraftChange while typing.
  useEffect(() => {
    if (isModal) {
      if (!open) {
        wasOpenRef.current = false;
        lastEmittedPromptRef.current = null;
        setActivePopover(null);
        return;
      }
      const justOpened = !wasOpenRef.current;
      wasOpenRef.current = true;
      if (initialTopic !== undefined) {
        if (justOpened || initialTopic !== lastEmittedPromptRef.current) {
          setPrompt(sanitizeDraftTopic(initialTopic));
        }
      }
      prevInitialTopicRef.current = initialTopic;
      return;
    }

    if (
      initialTopic !== undefined &&
      initialTopic !== prevInitialTopicRef.current &&
      initialTopic !== lastEmittedPromptRef.current
    ) {
      setPrompt(sanitizeDraftTopic(initialTopic));
    }
    prevInitialTopicRef.current = initialTopic;
  }, [initialTopic, isModal, open]);

  useEffect(() => {
    if (isModal && !open) return;
    if (initialAudience) {
      setAudience(initialAudience);
    }
  }, [initialAudience, isModal, open]);

  useEffect(() => {
    if (isModal && !open) return;
    if (initialStyle) {
      setStyle(initialStyle);
    }
  }, [initialStyle, isModal, open]);

  useEffect(() => {
    if (isModal && !open) return;
    const fromProp = normalizeLanguageTag(initialLanguage);
    if (fromProp) {
      setLanguage(fromProp);
      return;
    }
    if (typeof window === "undefined") return;
    if (!isModal) {
      const fromQuery = normalizeLanguageTag(
        new URLSearchParams(window.location.search).get("language")
      );
      if (fromQuery) {
        setLanguage(fromQuery);
        return;
      }
    }
    setLanguage(readInitialLanguage());
  }, [initialLanguage, isModal, open]);

  const [attachments, setAttachments] = useState<UploadAttachment[]>([]);
  const [noticeError, setNoticeError] = useState<string | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState<string>("");
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const settingsBtnRef = useRef<HTMLButtonElement | null>(null);
  const settingsPopoverRef = useRef<HTMLDivElement | null>(null);
  const languageBtnRef = useRef<HTMLButtonElement | null>(null);
  const languageMenuRef = useRef<HTMLDivElement | null>(null);
  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const objectUrlsRef = useRef<Set<string>>(new Set());

  const uploadsEnabled = flags.FLAG_UPLOADS;
  const audioUploadsEnabled = flags.FLAG_UPLOAD_AUDIO;
  const fixtureMode = isFixtureMode();
  const showDevDemoDot =
    fixtureMode && process.env.NODE_ENV === "development";

  const availableStyles: Array<{
    value: VisualStyle;
    label: string;
    hint: string;
  }> = [
    {
      value: "cutout",
      label: "Fastest: vector cut-out",
      hint: "F13 named vectors drawn live (~1–20 s/scene)",
    },
    ...(flags.FLAG_PHOTO_REVEAL
      ? [
          {
            value: "photo" as const,
            label: "Photo reveal",
            hint: "Slower · wipes from F13 diagram to photo (+2–7 s/scene)",
          },
        ]
      : []),
    ...(flags.FLAG_OMNI_CLIPS
      ? [
          {
            value: "clips" as const,
            label: "Video clips",
            hint: "Slower · adds Gemini Omni clips between scenes (+30 s/clip)",
          },
        ]
      : []),
  ];

  const effectiveStyle: VisualStyle = availableStyles.some(
    (item) => item.value === style
  )
    ? style
    : "cutout";

  const currentAudienceOption =
    AUDIENCE_OPTIONS.find((item) => item.value === audience) ??
    AUDIENCE_OPTIONS[1]!;
  const currentStyleOption =
    availableStyles.find((item) => item.value === effectiveStyle) ??
    availableStyles[0]!;
  const currentLanguageOption =
    LANGUAGE_OPTIONS.find((item) => item.value === language) ??
    LANGUAGE_OPTIONS[0]!;
  const hasCustomSettings =
    audience !== "teen" || effectiveStyle !== "cutout";

  const hasUploadingFiles = attachments.some(
    (item) => item.status === "uploading"
  );
  const readyAttachments = attachments.filter(
    (item) => item.status === "ready" && Boolean(item.uploadId)
  );

  const emitDraft = (overrides: Partial<ComposerDraft>) => {
    onDraftChange?.({
      prompt: overrides.prompt ?? prompt,
      audience: overrides.audience ?? audience,
      style: overrides.style ?? effectiveStyle,
      language: overrides.language ?? language,
    });
  };

  function updatePrompt(next: string) {
    lastEmittedPromptRef.current = next;
    setPrompt(next);
    emitDraft({ prompt: next });
  }

  function updateAudience(next: Audience) {
    setAudience(next);
    emitDraft({ audience: next });
  }

  function updateStyle(next: VisualStyle) {
    setStyle(next);
    emitDraft({ style: next });
  }

  const closePopover = useCallback((restoreFocus: boolean) => {
    setActivePopover((prev) => {
      if (restoreFocus) {
        if (prev === "settings") {
          requestAnimationFrame(() => settingsBtnRef.current?.focus());
        } else if (prev === "language") {
          requestAnimationFrame(() => languageBtnRef.current?.focus());
        }
      }
      return null;
    });
  }, []);

  // Move focus into popover / menu when opened, and handle outside click + Escape
  useEffect(() => {
    if (!activePopover) return;

    const raf = requestAnimationFrame(() => {
      if (activePopover === "settings") {
        const activeBtn =
          settingsPopoverRef.current?.querySelector<HTMLButtonElement>(
            'button[aria-pressed="true"]'
          ) ??
          settingsPopoverRef.current?.querySelector<HTMLButtonElement>(
            "button"
          );
        activeBtn?.focus();
      } else if (activePopover === "language") {
        const checkedItem =
          languageMenuRef.current?.querySelector<HTMLButtonElement>(
            'button[aria-checked="true"]'
          ) ??
          languageMenuRef.current?.querySelector<HTMLButtonElement>("button");
        checkedItem?.focus();
      }
    });

    const onPointerDown = (event: globalThis.MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        settingsPopoverRef.current?.contains(target) ||
        settingsBtnRef.current?.contains(target) ||
        languageMenuRef.current?.contains(target) ||
        languageBtnRef.current?.contains(target)
      ) {
        return;
      }
      setActivePopover(null);
    };

    const onKeyDownCapture = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        const triggerToFocus =
          activePopover === "settings"
            ? settingsBtnRef.current
            : languageBtnRef.current;
        setActivePopover(null);
        triggerToFocus?.focus();
      }
    };

    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDownCapture, true);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDownCapture, true);
    };
  }, [activePopover]);

  // Modal lifecycle: auto-focus textarea, Escape to close (when no popover is open), scroll lock
  useEffect(() => {
    if (!isModal || !open) return;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const raf = requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        const end = el.value.length;
        try {
          el.setSelectionRange(end, end);
        } catch {
          // Ignore selection errors in jsdom
        }
      }
    });

    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose?.();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      cancelAnimationFrame(raf);
      document.body.style.overflow = prevOverflow;
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [isModal, open, onClose]);

  // Clean up object URLs & active uploads on unmount
  useEffect(() => {
    const controllers = abortControllersRef.current;
    const urls = objectUrlsRef.current;
    return () => {
      for (const controller of controllers.values()) {
        controller.abort();
      }
      controllers.clear();
      for (const url of urls) {
        URL.revokeObjectURL(url);
      }
      urls.clear();
    };
  }, []);

  if (isModal && !open) {
    return null;
  }

  function selectLanguage(next: SupportedLanguage) {
    setLanguage(next);
    emitDraft({ language: next });
    persistSelectedLanguage(next);
  }

  function togglePopover(target: Exclude<ActivePopover, null>) {
    setActivePopover((prev) => (prev === target ? null : target));
  }

  function createPreviewUrl(
    file: File,
    kind: "image" | "pdf" | "audio"
  ): string | null {
    if (kind !== "image") return null;
    if (
      typeof URL === "undefined" ||
      typeof URL.createObjectURL !== "function"
    ) {
      return null;
    }
    const url = URL.createObjectURL(file);
    objectUrlsRef.current.add(url);
    return url;
  }

  function revokePreviewUrl(url: string | null) {
    if (!url) return;
    if (objectUrlsRef.current.has(url)) {
      URL.revokeObjectURL(url);
      objectUrlsRef.current.delete(url);
    }
  }

  async function processSelectedFiles(fileList: FileList | File[]) {
    if (!uploadsEnabled) return;
    const files = Array.from(fileList);
    if (files.length === 0) return;

    setNoticeError(null);
    const errors: string[] = [];
    let runningCount = attachments.length;

    const acceptedEntries: Array<{
      file: File;
      record: UploadAttachment;
      controller: AbortController;
    }> = [];

    for (const file of files) {
      const check = validateUploadFile(file, {
        allowAudio: audioUploadsEnabled,
        currentCount: runningCount,
      });

      if (!check.ok) {
        errors.push(check.error);
        continue;
      }

      runningCount += 1;
      const localId =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `local-${Date.now()}-${runningCount}`;
      const previewUrl = createPreviewUrl(file, check.kind);
      const controller = new AbortController();
      abortControllersRef.current.set(localId, controller);

      acceptedEntries.push({
        file,
        controller,
        record: {
          localId,
          name: file.name.replace(/\p{Cc}/gu, "").trim() || "upload",
          mime: check.mime,
          kind: check.kind,
          bytes: file.size,
          previewUrl,
          status: "uploading",
        },
      });
    }

    if (errors.length > 0) {
      setNoticeError(errors.join(" "));
    }

    if (acceptedEntries.length === 0) {
      return;
    }

    setAttachments((prev) => [
      ...prev,
      ...acceptedEntries.map((entry) => entry.record),
    ]);
    setLiveAnnouncement(
      `Uploading ${acceptedEntries.map((e) => e.record.name).join(", ")}`
    );

    await Promise.all(
      acceptedEntries.map(async ({ file, record, controller }) => {
        try {
          const signed = await uploadFileWithSignedUrl(
            file,
            record.mime,
            controller.signal
          );
          abortControllersRef.current.delete(record.localId);
          setAttachments((prev) =>
            prev.map((item) =>
              item.localId === record.localId
                ? {
                    ...item,
                    status: "ready",
                    uploadId: signed.upload_id,
                    path: signed.path,
                    error: undefined,
                  }
                : item
            )
          );
          setLiveAnnouncement(`${record.name} attached and ready.`);
        } catch (err) {
          abortControllersRef.current.delete(record.localId);
          if (controller.signal.aborted) return;
          const message =
            err instanceof Error
              ? err.message
              : "Could not upload file. Remove it or try again.";
          setAttachments((prev) =>
            prev.map((item) =>
              item.localId === record.localId
                ? {
                    ...item,
                    status: "error",
                    error: message,
                  }
                : item
            )
          );
          setNoticeError(message);
          setLiveAnnouncement(`Upload failed for ${record.name}.`);
        }
      })
    );
  }

  function handleFileInputChange(event: ChangeEvent<HTMLInputElement>) {
    if (event.target.files && event.target.files.length > 0) {
      void processSelectedFiles(event.target.files);
    }
    event.target.value = "";
  }

  function handleRemoveAttachment(localId: string) {
    const controller = abortControllersRef.current.get(localId);
    if (controller) {
      controller.abort();
      abortControllersRef.current.delete(localId);
    }
    setAttachments((prev) => {
      const target = prev.find((item) => item.localId === localId);
      if (target) {
        revokePreviewUrl(target.previewUrl);
        setLiveAnnouncement(`Removed ${target.name}.`);
      }
      return prev.filter((item) => item.localId !== localId);
    });
  }

  function handleDragOver(event: DragEvent<HTMLFormElement>) {
    if (!uploadsEnabled) return;
    if (event.dataTransfer.types.includes("Files")) {
      event.preventDefault();
      setIsDragging(true);
    }
  }

  function handleDragLeave(event: DragEvent<HTMLFormElement>) {
    if (!uploadsEnabled) return;
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
      return;
    }
    setIsDragging(false);
  }

  function handleDrop(event: DragEvent<HTMLFormElement>) {
    if (!uploadsEnabled) return;
    event.preventDefault();
    setIsDragging(false);
    if (event.dataTransfer.files && event.dataTransfer.files.length > 0) {
      void processSelectedFiles(event.dataTransfer.files);
    }
  }

  async function submitLesson() {
    if (submitting || hasUploadingFiles) return;
    setActivePopover(null);
    setNoticeError(null);

    const resolvedPrompt = resolveSubmissionPrompt(
      prompt,
      readyAttachments.map((item) => item.name),
      EXAMPLE_CHIPS[0]
    );

    setSubmitting(true);
    try {
      const res = await createLesson({
        prompt: resolvedPrompt,
        upload_ids: readyAttachments
          .map((item) => item.uploadId)
          .filter((id): id is string => Boolean(id)),
        audience,
        style: effectiveStyle,
        language,
      });
      onLessonCreated?.({
        lessonId: res.lesson_id,
        prompt: resolvedPrompt,
        audience,
        style: effectiveStyle,
        language,
      });
      if (isModal) {
        onClose?.();
      }
      router.push(`/lesson/${encodeURIComponent(res.lesson_id)}`);
    } catch (err) {
      const message =
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : "Could not start the lesson. Check your connection and try again.";
      setNoticeError(message);
    } finally {
      setSubmitting(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submitLesson();
  }

  function handleTextareaKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void submitLesson();
    }
  }

  function handleCycleSegment<T extends string>(
    event: KeyboardEvent<HTMLButtonElement>,
    values: readonly T[],
    current: T,
    onSelect: (next: T) => void
  ) {
    if (isEditableEventTarget(event.target)) return;
    if (
      event.key !== "ArrowRight" &&
      event.key !== "ArrowLeft" &&
      event.key !== "ArrowDown" &&
      event.key !== "ArrowUp"
    ) {
      return;
    }
    event.preventDefault();
    const currentIndex = values.indexOf(current);
    if (currentIndex === -1) return;
    const delta =
      event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
    const nextIndex = (currentIndex + delta + values.length) % values.length;
    const nextValue = values[nextIndex];
    if (nextValue) {
      onSelect(nextValue);
      const group = event.currentTarget.parentElement;
      const buttons = group?.querySelectorAll<HTMLButtonElement>("button");
      buttons?.[nextIndex]?.focus();
    }
  }

  function handleSettingsPopoverKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    trapTabWithin(event, settingsPopoverRef.current);
  }

  function handleLanguageMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const container = languageMenuRef.current;
    if (!container) return;

    if (event.key === "Tab") {
      trapTabWithin(event, container);
      return;
    }
    if (isEditableEventTarget(event.target)) return;

    const items = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitemradio"]'
      )
    );
    if (items.length === 0) return;

    const activeIdx = items.indexOf(
      document.activeElement as HTMLButtonElement
    );

    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      event.preventDefault();
      const nextIdx = activeIdx === -1 ? 0 : (activeIdx + 1) % items.length;
      const nextLang = LANGUAGE_OPTIONS[nextIdx]?.value;
      if (nextLang) selectLanguage(nextLang);
      items[nextIdx]?.focus();
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      event.preventDefault();
      const prevIdx =
        activeIdx <= 0 ? items.length - 1 : (activeIdx - 1) % items.length;
      const prevLang = LANGUAGE_OPTIONS[prevIdx]?.value;
      if (prevLang) selectLanguage(prevLang);
      items[prevIdx]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      const firstLang = LANGUAGE_OPTIONS[0]?.value;
      if (firstLang) selectLanguage(firstLang);
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      const lastIdx = items.length - 1;
      const lastLang = LANGUAGE_OPTIONS[lastIdx]?.value;
      if (lastLang) selectLanguage(lastLang);
      items[lastIdx]?.focus();
    }
  }

  function handleModalKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (activePopover) return;
    trapTabWithin(event, dialogRef.current);
  }

  function handleBackdropClick(event: MouseEvent<HTMLDivElement>) {
    if (event.target === event.currentTarget) {
      onClose?.();
    }
  }

  const uploadLimitsTooltip = `Attach file · ${getUploadLimitsSummary(audioUploadsEnabled)}`;
  const attachAriaLabel = audioUploadsEnabled
    ? "Attach image, PDF, or audio"
    : "Attach image or PDF";

  const sheetForm = (
    <form
      data-testid="composer-sheet"
      data-composer-variant={variant}
      data-no-rub=""
      onSubmit={handleSubmit}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      aria-label="Lesson prompt composer"
      className={`relative flex flex-col gap-3 rounded-[14px] border bg-fg-sheet p-4 transition-colors sm:p-5 ${
        isModal
          ? "shadow-[0_24px_64px_rgba(20,36,28,0.28),0_3px_10px_rgba(20,36,28,0.12)]"
          : "shadow-[0_2px_0_rgba(35,54,45,0.06)]"
      } ${
        isDragging
          ? "border-fg-forest ring-2 ring-fg-ochre"
          : "border-[#96a394]"
      } ${!isModal ? className : ""}`}
    >
      {/* Subtle ochre tape mark on the Field Guide sheet */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute -top-2.5 left-1/2 h-4 w-24 -translate-x-1/2 -rotate-2 border border-fg-forest/15 bg-fg-ochre/80"
      />

      {/* Screen-reader live status region */}
      <span className="sr-only" aria-live="polite">
        {liveAnnouncement}
      </span>

      {/* Title row: inline Leaf SVG + Question label (+ Close button in modal variant) */}
      <div className="flex items-center justify-between gap-2">
        <div className="inline-flex min-w-0 items-center gap-2.5">
          <LeafMark />
          <label
            htmlFor={topicInputId}
            className="font-heading text-[1.35rem] font-medium leading-tight tracking-[-0.03em] text-fg-ink sm:text-[1.65rem]"
          >
            What do you want to{" "}
            <em className="italic text-fg-forest">learn?</em>
          </label>
          {showDevDemoDot && (
            <span
              aria-hidden="true"
              title="Demo mode (cached heart fixture)"
              data-testid="composer-dev-demo-dot"
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-fg-ochre ring-1 ring-fg-forest/40"
            />
          )}
        </div>

        {isModal && (
          <button
            type="button"
            onClick={() => onClose?.()}
            aria-label="Close composer"
            className="grid h-11 w-11 shrink-0 place-items-center rounded-[8px] border border-[#c6c9b8] bg-fg-paper text-fg-ink transition-colors hover:border-fg-forest hover:bg-fg-ochre/30 hover:text-fg-forest"
          >
            <svg
              viewBox="0 0 16 16"
              className="h-4 w-4"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        )}
      </div>

      {/* Unified minimalist chat input box */}
      <div
        data-testid="composer-input-box"
        className="flex flex-col rounded-[12px] border border-[#849284] bg-white transition-shadow focus-within:border-fg-forest focus-within:shadow-[0_0_0_2px_rgba(36,86,66,0.2)]"
      >
        <textarea
          ref={textareaRef}
          id={topicInputId}
          name="prompt"
          rows={isModal ? 2 : 3}
          maxLength={MAX_PROMPT_LENGTH}
          value={prompt}
          onChange={(event) => {
            updatePrompt(event.target.value);
            if (noticeError) setNoticeError(null);
          }}
          onKeyDown={handleTextareaKeyDown}
          placeholder="Ask about anything, or attach a photo, PDF, or voice note…"
          className={`${
            isModal ? "min-h-[64px] sm:min-h-[76px]" : "min-h-[76px]"
          } w-full resize-none rounded-t-[12px] border-0 bg-transparent px-3.5 pb-1.5 pt-3 text-base leading-relaxed text-fg-ink placeholder:text-fg-muted/85 focus:outline-none focus-visible:outline-none`}
        />

        {/* Attached files as compact chips above the bottom control row */}
        <UploadTray
          attachments={attachments}
          onRemove={handleRemoveAttachment}
          disabled={submitting}
        />

        {/* Bottom control row inside the input box */}
        <div className="flex items-center justify-between gap-2 px-2.5 pb-2.5 pt-1">
          <div className="relative flex items-center gap-1">
            {uploadsEnabled && (
              <>
                <input
                  ref={fileInputRef}
                  id={fileInputId}
                  type="file"
                  multiple
                  tabIndex={-1}
                  accept={getFileAcceptAttribute(audioUploadsEnabled)}
                  onChange={handleFileInputChange}
                  data-testid="file-upload-input"
                  className="sr-only"
                />
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => fileInputRef.current?.click()}
                  aria-label={attachAriaLabel}
                  title={uploadLimitsTooltip}
                  data-testid="composer-attach-button"
                  className="inline-flex h-11 w-11 items-center justify-center rounded-[8px] text-fg-ink transition-colors hover:bg-fg-paper hover:text-fg-forest disabled:opacity-45"
                >
                  <svg
                    viewBox="0 0 20 20"
                    className="h-[18px] w-[18px] shrink-0"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M13.5 6.5l-5.8 5.8a2.1 2.1 0 003 3l6.4-6.4a4.2 4.2 0 00-6-6l-6.4 6.4a6.3 6.3 0 008.9 8.9l5.2-5.2" />
                  </svg>
                </button>
              </>
            )}

            {/* Settings trigger + compact segmented popover */}
            <button
              ref={settingsBtnRef}
              type="button"
              aria-label="Lesson settings"
              title={`Settings: ${currentAudienceOption.label} · ${currentStyleOption.label}`}
              aria-expanded={activePopover === "settings"}
              aria-controls={settingsPopoverId}
              data-testid="composer-settings-trigger"
              onClick={() => togglePopover("settings")}
              className={`relative inline-flex h-11 w-11 items-center justify-center rounded-[8px] transition-colors ${
                activePopover === "settings"
                  ? "bg-fg-ochre/65 text-fg-forest"
                  : "text-fg-ink hover:bg-fg-paper hover:text-fg-forest"
              }`}
            >
              <svg
                viewBox="0 0 24 24"
                className="h-[17px] w-[17px] shrink-0"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
              {hasCustomSettings && (
                <span
                  aria-hidden="true"
                  className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-fg-forest"
                />
              )}
            </button>

            {activePopover === "settings" && (
              <section
                ref={settingsPopoverRef}
                id={settingsPopoverId}
                aria-label="Lesson settings"
                data-testid="composer-settings-popover"
                onKeyDown={handleSettingsPopoverKeyDown}
                className="absolute left-0 top-full z-50 mt-2 flex w-[min(314px,calc(100vw-4.5rem))] flex-col gap-2.5 rounded-[11px] border border-[#96a394] bg-fg-sheet p-3 shadow-[0_16px_40px_rgba(20,36,28,0.22)] sm:w-[376px]"
              >
                <div className="space-y-1">
                  <span className="block font-label text-[10px] font-semibold uppercase tracking-[0.07em] text-fg-muted">
                    Audience
                  </span>
                  <div
                    role="group"
                    aria-label="Audience"
                    className="grid grid-cols-3 gap-1 rounded-[8px] border border-[#d4d1c2] bg-fg-paper p-0.5"
                  >
                    {AUDIENCE_OPTIONS.map((item) => {
                      const active = audience === item.value;
                      return (
                        <button
                          key={item.value}
                          type="button"
                          aria-pressed={active}
                          title={item.hint}
                          onClick={() => updateAudience(item.value)}
                          onKeyDown={(ev) =>
                            handleCycleSegment(
                              ev,
                              AUDIENCE_OPTIONS.map((a) => a.value),
                              audience,
                              updateAudience
                            )
                          }
                          className={`min-h-[44px] rounded-[6px] border px-2 py-1 text-xs font-semibold transition-colors lg:min-h-[34px] ${
                            active
                              ? "border-fg-forest bg-fg-ochre text-fg-forest shadow-[0_1px_2px_rgba(20,36,28,0.08)]"
                              : "border-transparent text-fg-ink hover:text-fg-forest"
                          }`}
                        >
                          {item.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-1">
                  <span className="block font-label text-[10px] font-semibold uppercase tracking-[0.07em] text-fg-muted">
                    Visual style
                  </span>
                  <div
                    role="group"
                    aria-label="Visual style"
                    className="flex flex-wrap gap-1 rounded-[8px] border border-[#d4d1c2] bg-fg-paper p-0.5"
                  >
                    {availableStyles.map((item) => {
                      const active = effectiveStyle === item.value;
                      return (
                        <button
                          key={item.value}
                          type="button"
                          aria-pressed={active}
                          title={item.hint}
                          onClick={() => updateStyle(item.value)}
                          onKeyDown={(ev) =>
                            handleCycleSegment(
                              ev,
                              availableStyles.map((s) => s.value),
                              effectiveStyle,
                              updateStyle
                            )
                          }
                          className={`min-h-[44px] flex-1 whitespace-nowrap rounded-[6px] border px-2.5 py-1 text-xs font-semibold transition-colors lg:min-h-[34px] ${
                            active
                              ? "border-fg-forest bg-fg-ochre text-fg-forest shadow-[0_1px_2px_rgba(20,36,28,0.08)]"
                              : "border-transparent text-fg-ink hover:text-fg-forest"
                          }`}
                        >
                          {item.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </section>
            )}

            {/* Language trigger (globe + current code) + accessible menu */}
            <div className="relative">
              <button
                ref={languageBtnRef}
                type="button"
                aria-label={`Language: ${currentLanguageOption.label}`}
                title={`Lesson language: ${currentLanguageOption.label}`}
                aria-haspopup="menu"
                aria-expanded={activePopover === "language"}
                aria-controls={languageMenuId}
                data-testid="composer-language-trigger"
                onClick={() => togglePopover("language")}
                className={`inline-flex h-11 min-w-[44px] items-center justify-center gap-1.5 rounded-[8px] px-2 transition-colors ${
                  activePopover === "language"
                    ? "bg-fg-ochre/65 text-fg-forest"
                    : "text-fg-ink hover:bg-fg-paper hover:text-fg-forest"
                }`}
              >
                <svg
                  viewBox="0 0 20 20"
                  className="h-[17px] w-[17px] shrink-0"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.65"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="10" cy="10" r="7.25" />
                  <path d="M2.9 10h14.2M10 2.75c2 2.1 3.1 4.65 3.1 7.25S12 15.15 10 17.25c-2-2.1-3.1-4.65-3.1-7.25S8 4.85 10 2.75z" />
                </svg>
                <span className="font-label text-xs font-semibold uppercase tracking-[0.05em]">
                  {currentLanguageOption.shortCode}
                </span>
              </button>

              {activePopover === "language" && (
                <div
                  ref={languageMenuRef}
                  id={languageMenuId}
                  role="menu"
                  aria-label="Lesson language"
                  data-testid="composer-language-menu"
                  onKeyDown={handleLanguageMenuKeyDown}
                  className="absolute left-0 top-full z-50 mt-2 flex w-[196px] flex-col gap-0.5 rounded-[11px] border border-[#96a394] bg-fg-sheet p-1.5 shadow-[0_16px_40px_rgba(20,36,28,0.22)]"
                >
                  {LANGUAGE_OPTIONS.map((item) => {
                    const active = language === item.value;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        title={item.hint}
                        data-language={item.value}
                        onClick={() => {
                          selectLanguage(item.value);
                          closePopover(true);
                        }}
                        className={`flex min-h-[44px] w-full items-center justify-between rounded-[7px] px-2.5 py-1 text-left text-[13px] transition-colors lg:min-h-[34px] ${
                          active
                            ? "bg-fg-ochre font-semibold text-fg-forest"
                            : "font-medium text-fg-ink hover:bg-fg-paper hover:text-fg-forest"
                        }`}
                      >
                        <span>{item.label}</span>
                        <span className="inline-flex items-center gap-1.5 font-label text-[11px] uppercase tracking-[0.04em] text-fg-muted">
                          <span>{item.shortCode}</span>
                          {active && (
                            <span aria-hidden="true" className="text-fg-forest">
                              ✓
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          <button
            type="submit"
            disabled={submitting || hasUploadingFiles}
            className="fg-btn-primary min-h-[44px] shrink-0 rounded-[8px] px-4 py-2 text-sm"
          >
            {hasUploadingFiles
              ? "Uploading…"
              : submitting
                ? "Creating…"
                : "Create video"}
          </button>
        </div>
      </div>

      {/* Validation / API error banner (only shown on error) */}
      {noticeError && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 rounded-[8px] border border-fg-russet bg-fg-russet/10 px-3 py-2 text-xs font-medium leading-relaxed text-fg-ink sm:text-sm"
        >
          <span>{noticeError}</span>
          <button
            type="button"
            onClick={() => setNoticeError(null)}
            aria-label="Dismiss alert"
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded px-2 py-0.5 font-label text-xs font-semibold text-fg-russet hover:bg-fg-russet/15 lg:min-h-[28px] lg:min-w-0"
          >
            ✕
          </button>
        </div>
      )}

      {/* Outside, below the box: only the Try: chips */}
      <div
        role="group"
        aria-label="Example topics"
        className="flex flex-wrap items-center gap-1.5"
      >
        <span className="font-label text-[11px] font-semibold uppercase tracking-[0.07em] text-fg-muted">
          Try:
        </span>
        {EXAMPLE_CHIPS.map((chip) => {
          const isSelected = prompt.trim() === chip;
          return (
            <button
              key={chip}
              type="button"
              aria-pressed={isSelected}
              onClick={() => {
                updatePrompt(chip);
                setNoticeError(null);
                textareaRef.current?.focus();
              }}
              className={`inline-flex min-h-[44px] items-center rounded-[8px] border px-2.5 py-1 text-left text-xs font-semibold transition-colors sm:text-[13px] lg:min-h-[36px] ${
                isSelected
                  ? "border-fg-forest bg-fg-ochre text-fg-forest"
                  : "border-[#c6c9b8] bg-fg-paper/80 text-fg-ink hover:border-fg-forest hover:bg-fg-ochre/30 hover:text-fg-forest"
              }`}
            >
              {chip}
            </button>
          );
        })}
      </div>
    </form>
  );

  if (isModal) {
    const modalTree = (
      <div
        data-testid="composer-modal-backdrop"
        data-no-rub=""
        onClick={handleBackdropClick}
        className="field-guide fixed inset-0 z-[100] flex items-center justify-center bg-[#18261f]/60 p-3 backdrop-blur-[3px] sm:p-5"
      >
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label="Lesson composer"
          data-testid="composer-modal"
          onKeyDown={handleModalKeyDown}
          className={`max-h-[calc(100dvh-1.5rem)] w-full max-w-[680px] overflow-y-auto pt-2 ${className}`}
        >
          {sheetForm}
        </div>
      </div>
    );

    if (typeof document !== "undefined") {
      return createPortal(modalTree, document.body);
    }
    return modalTree;
  }

  return sheetForm;
}

export default Composer;
