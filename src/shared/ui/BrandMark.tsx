import { cn } from '@/shared/utils';

type BrandMarkProps = {
  /** Sets the size and the corner radius, which differ between the places that show it. */
  className?: string;
};

/**
 * The CodeHQ mark, a headquarters flag with a prompt on it. Used by the sidebar
 * and settings modules next to the wordmark, which names it for screen readers.
 * Inline, so it also shows when the app is served from a path prefix; keep the
 * shapes in step with public/logo.svg.
 */
export function BrandMark({ className }: BrandMarkProps) {
  return (
    <span className={cn('flex flex-shrink-0 items-center justify-center bg-primary/90 text-primary-foreground shadow-sm', className)}>
      <svg
        viewBox="0 0 32 32"
        className="h-full w-full"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M8.5 7.5v18" />
        <path d="M8.5 7.5h15a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1h-15" />
        <path d="m13 10.75 2.75 2.5L13 15.75" />
        <path d="M17.75 15.75h2.75" />
      </svg>
    </span>
  );
}
