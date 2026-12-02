import { memo } from 'react';
import { ActivityIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn, readContextUsagePercent } from '@/shared/utils';

type TokenUsageSummaryProps = {
  usage: Record<string, unknown> | null;
  onClick?: () => void;
};

const formatTokenCount = (value: number) => {
  if (!Number.isFinite(value) || value <= 0) {
    return '0';
  }

  // Thresholds sit where rounding would carry into the next unit, so 9,960 reads "10K", not "10.0K".
  if (value >= 999_500) {
    return `${(value / 1_000_000).toFixed(value >= 9_950_000 ? 0 : 1)}M`;
  }

  if (value >= 9_950) {
    return `${Math.round(value / 1_000)}K`;
  }

  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}K`;
  }

  return value.toLocaleString();
};

const readUsageNumber = (value: unknown) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const GAUGE_RADIUS = 8;
const GAUGE_CIRCUMFERENCE = 2 * Math.PI * GAUGE_RADIUS;

const gaugeTone = (percent: number) => {
  if (percent >= 90) return 'text-red-600 dark:text-red-400';
  if (percent >= 75) return 'text-amber-600 dark:text-amber-400';
  return 'text-primary';
};

function ContextGauge({ percent }: { percent: number }) {
  return (
    <svg
      viewBox="0 0 20 20"
      className={cn('h-4 w-4 flex-shrink-0 -rotate-90 transition-colors sm:h-[18px] sm:w-[18px]', gaugeTone(percent))}
      data-testid="context-gauge"
      aria-hidden="true"
    >
      <circle cx="10" cy="10" r={GAUGE_RADIUS} fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="3" />
      <circle
        cx="10"
        cy="10"
        r={GAUGE_RADIUS}
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
        strokeDasharray={GAUGE_CIRCUMFERENCE}
        strokeDashoffset={GAUGE_CIRCUMFERENCE * (1 - percent / 100)}
        className="transition-[stroke-dashoffset] duration-500 motion-reduce:transition-none"
      />
    </svg>
  );
}

/**
 * Rendered by chat's ChatComposer to show the session's context-window usage
 * and open the detailed token breakdown on click.
 */
function TokenUsageSummary({ usage, onClick }: TokenUsageSummaryProps) {
  const { t } = useTranslation();
  const breakdown =
    usage?.breakdown && typeof usage.breakdown === 'object'
      ? usage.breakdown as Record<string, unknown>
      : null;
  const inputTokens = readUsageNumber(usage?.inputTokens ?? breakdown?.input);
  const outputTokens = readUsageNumber(usage?.outputTokens ?? breakdown?.output);
  const usedTokens = readUsageNumber(usage?.used) || inputTokens + outputTokens;
  const contextPercent = readContextUsagePercent(usage);
  const title = contextPercent === null
    ? t('chat:misc.tokensUsed', { count: usedTokens })
    : t('chat:context.usage', {
      percent: contextPercent,
      used: formatTokenCount(usedTokens),
      total: formatTokenCount(readUsageNumber(usage?.contextWindow)),
    });

  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/70 bg-background/70 px-2 text-xs text-muted-foreground shadow-sm transition-colors hover:border-primary/25 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 sm:gap-2 sm:px-2.5"
      title={title}
      aria-label={t('chat:misc.showTokenUsage')}
      aria-description={title}
    >
      {contextPercent === null ? (
        <span className="hidden h-5 w-5 place-items-center rounded-md bg-primary/10 text-primary sm:grid">
          <ActivityIcon className="h-3.5 w-3.5" />
        </span>
      ) : (
        <ContextGauge percent={contextPercent} />
      )}
      {/* On a phone the gauge says enough; its width is what keeps the footer on one row. */}
      <span className={cn('font-medium text-foreground', contextPercent !== null && 'hidden sm:inline')}>
        {formatTokenCount(usedTokens)}
      </span>
      <span className="hidden text-muted-foreground/70 sm:inline">
        {contextPercent === null ? t('chat:misc.tokensLabel', { count: usedTokens }) : `${contextPercent}%`}
      </span>
    </button>
  );
}

/** Memoized: the composer re-renders on every keystroke and this row's numbers only move when a turn ends. */
export default memo(TokenUsageSummary);
