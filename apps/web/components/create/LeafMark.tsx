export interface LeafMarkProps {
  className?: string;
  size?: number;
}

/**
 * Inline Field Guide leaf emblem (`docs/branding/assets/leaf.svg`).
 * Rendered inline so it never produces a broken-image icon or extra network
 * request and remains compliant with strict CSP (#78).
 */
export function LeafMark({
  className = "h-6 w-6 shrink-0 text-fg-forest",
  size = 24,
}: LeafMarkProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      data-testid="leaf-mark"
      className={className}
    >
      <path d="M4 21 17 8M6.5 16.5C3 8 10 3 21 3c0 10-4 17-14.5 13.5ZM10 13l-.5-4m4 1 3 .3" />
    </svg>
  );
}

export default LeafMark;
