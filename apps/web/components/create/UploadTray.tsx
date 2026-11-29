"use client";

import { formatBytes, type UploadAttachment } from "./upload-utils";

export interface UploadTrayProps {
  attachments: UploadAttachment[];
  onRemove: (localId: string) => void;
  disabled?: boolean;
}

/**
 * Compact file attachment chips displayed inside the composer box
 * directly above the bottom control row: `(name, size, ×)`.
 */
export function UploadTray({
  attachments,
  onRemove,
  disabled = false,
}: UploadTrayProps) {
  if (attachments.length === 0) return null;

  return (
    <ul
      aria-label="Attached files"
      className="flex max-h-28 flex-wrap items-center gap-1.5 overflow-y-auto px-3 pb-1.5 pt-0.5"
    >
      {attachments.map((item) => (
        <li
          key={item.localId}
          data-testid={`upload-item-${item.kind}`}
          title={item.error ?? `${item.name} (${formatBytes(item.bytes)})`}
          className={`inline-flex max-w-full items-center gap-1.5 rounded-[7px] border px-2 py-1 text-xs transition-colors ${
            item.status === "error"
              ? "border-fg-russet bg-fg-russet/10 text-fg-russet"
              : "border-[#c6c9b8] bg-fg-paper/85 text-fg-ink"
          }`}
        >
          {item.kind === "image" && item.previewUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={item.previewUrl}
              alt={`Preview of ${item.name}`}
              className="h-4 w-4 shrink-0 rounded-[3px] border border-fg-line bg-fg-sheet object-cover"
            />
          ) : item.kind === "pdf" ? (
            <svg
              viewBox="0 0 16 16"
              className="h-3.5 w-3.5 shrink-0 text-fg-russet"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M4 1.8h5.2L12.5 5v9.2H4z" />
              <path d="M9 1.8V5h3.5" />
            </svg>
          ) : (
            <svg
              viewBox="0 0 16 16"
              className="h-3.5 w-3.5 shrink-0 text-fg-forest"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="5.5" y="2" width="5" height="7.5" rx="2.5" />
              <path d="M3.5 7.5a4.5 4.5 0 009 0M8 12v2.2" />
            </svg>
          )}

          <span className="max-w-[140px] truncate font-medium sm:max-w-[200px]">
            {item.name}
          </span>

          <span
            aria-hidden="true"
            className="text-[10px] text-fg-muted/70"
          >
            ·
          </span>

          <span className="shrink-0 font-label text-[11px] text-fg-muted">
            {item.status === "uploading"
              ? "Uploading…"
              : item.status === "error"
                ? "Failed"
                : formatBytes(item.bytes)}
          </span>

          <button
            type="button"
            disabled={disabled}
            onClick={() => onRemove(item.localId)}
            aria-label={`Remove ${item.name}`}
            className="ml-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] text-fg-muted transition-colors hover:bg-fg-russet/15 hover:text-fg-russet disabled:opacity-45"
          >
            <span aria-hidden="true" className="text-sm leading-none">
              ×
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
