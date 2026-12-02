import { cn } from '@/shared/utils';

type BrandMarkProps = {
  /** Sets the size and the corner radius, which differ between the places that show it. */
  className?: string;
};

/**
 * The CodeHQ mark: a fortress that reads as an H, with a terminal cursor lit in
 * its gate. Used by the auth, settings and sidebar modules next to the wordmark,
 * which names it for screen readers. Inline, so it also shows when the app is
 * served from a path prefix; keep the shapes in step with public/logo.svg.
 */
export function BrandMark({ className }: BrandMarkProps) {
  return (
    <span
      className={cn(
        'flex flex-shrink-0 items-center justify-center bg-gradient-to-br from-[#2b2a5e] to-[#12112b] shadow-sm ring-1 ring-inset ring-white/10',
        className,
      )}
    >
      <svg viewBox="0 0 32 32" className="h-[81.25%] w-[81.25%]" aria-hidden="true">
        <path fill="#f8f7ff" d="M4 4h2v4h4V4h2v8h8V4h2v4h4V4h2v24h-8V18h-8v10H4z" />
        <path fill="#ffb224" d="M14 20h4v8h-4z" />
      </svg>
    </span>
  );
}
