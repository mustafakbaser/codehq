import { FoldVertical } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { readContextUsagePercent } from '@/shared/utils';

type ContextNearlyFullNoticeProps = {
  usage: Record<string, unknown> | null;
  /** Absent while compacting now would disturb a draft or a running turn. */
  onCompact?: () => void;
};

/** Early enough to compact on the user's terms, before the provider does it mid-task. */
const NEARLY_FULL_PERCENT = 85;

/** Rendered by chat's ChatComposer above the input once little of the context window is left. */
export default function ContextNearlyFullNotice({ usage, onCompact }: ContextNearlyFullNoticeProps) {
  const { t } = useTranslation('chat');
  const percent = readContextUsagePercent(usage);
  if (percent === null || percent < NEARLY_FULL_PERCENT) {
    return null;
  }

  return (
    <div
      role="status"
      className="mx-auto mb-2 flex min-h-10 chat-content-width items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-xs text-foreground"
    >
      <FoldVertical className="h-3.5 w-3.5 flex-shrink-0 text-amber-800 dark:text-amber-400" aria-hidden="true" />
      <span className="min-w-0 flex-1">{t('context.nearlyFull', { percent })}</span>
      {onCompact && (
        <button
          type="button"
          onClick={onCompact}
          className="min-h-8 flex-shrink-0 rounded-lg px-2.5 font-medium text-amber-800 transition-colors hover:bg-amber-500/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:text-amber-300"
        >
          {t('context.compact')}
        </button>
      )}
    </div>
  );
}
