import { ChevronRight, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { FileStatusCode } from '@/shared/types';
import { getStatusBadgeClass, getStatusLabelKey } from '@/modules/git-panel/utils/gitPanelUtils';
import GitDiffViewer from '@/modules/git-panel/GitDiffViewer';

type FileChangeItemProps = {
  filePath: string;
  status: FileStatusCode;
  isMobile: boolean;
  isExpanded: boolean;
  isSelected: boolean;
  diff?: string;
  wrapText: boolean;
  onToggleSelected: (filePath: string) => void;
  onToggleExpanded: (filePath: string) => void;
  onOpenFile: (filePath: string) => void;
  onToggleWrapText: () => void;
  onRequestFileAction: (filePath: string, status: FileStatusCode) => void;
};

/** Rendered by FileChangeList for one changed file, with its status badge, row actions and expandable diff. */
export default function FileChangeItem({
  filePath,
  status,
  isMobile,
  isExpanded,
  isSelected,
  diff,
  wrapText,
  onToggleSelected,
  onToggleExpanded,
  onOpenFile,
  onToggleWrapText,
  onRequestFileAction,
}: FileChangeItemProps) {
  const { t } = useTranslation();
  const statusLabel = t(getStatusLabelKey(status));
  const badgeClass = getStatusBadgeClass(status);

  return (
    <div className="border-b border-border last:border-0">
      <div className={`flex items-center transition-colors hover:bg-accent/50 ${isMobile ? 'py-1.5 pl-2 pr-5' : 'py-2 pl-3 pr-5'}`}>
        {/* The label is the target; the box alone is too small to hit. */}
        <label className="-ml-1 mr-1 grid h-8 w-8 flex-shrink-0 cursor-pointer place-items-center" onClick={(event) => event.stopPropagation()}>
          <input
            type="checkbox"
            checked={isSelected}
            onChange={() => onToggleSelected(filePath)}
            aria-label={filePath}
            className="h-4 w-4 rounded border-border bg-background text-primary checked:bg-primary focus-visible:ring-primary/40"
          />
        </label>

        <div className="flex min-w-0 flex-1 items-center">
          <button
            onClick={(event) => {
              event.stopPropagation();
              onToggleExpanded(filePath);
            }}
            className="mr-1 grid h-7 w-7 flex-shrink-0 place-items-center rounded hover:bg-accent"
            aria-expanded={isExpanded}
            aria-label={isExpanded ? t('git:item.collapseDiff') : t('git:item.expandDiff')}
            title={isExpanded ? t('git:item.collapseDiff') : t('git:item.expandDiff')}
          >
            <ChevronRight className={`h-3 w-3 transition-transform ${isExpanded ? 'rotate-90' : 'rotate-0'}`} />
          </button>

          <button
            type="button"
            className={`min-w-0 flex-1 truncate rounded text-left ${isMobile ? 'min-h-9 text-[13px]' : 'min-h-7 text-sm'} hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}
            onClick={(event) => {
              event.stopPropagation();
              onOpenFile(filePath);
            }}
            title={t('git:item.openFileTitle')}
          >
            {filePath}
          </button>

          <span className="flex items-center gap-1">
            {(status === 'M' || status === 'D' || status === 'U') && (
              <button
                onClick={(event) => {
                  event.stopPropagation();
                  onRequestFileAction(filePath, status);
                }}
                aria-label={status === 'U' ? t('git:item.deleteUntrackedTitle') : t('git:item.discardChangesTitle')}
                className={`${isMobile ? 'min-h-9 px-2 text-xs' : 'min-h-7 min-w-7 justify-center'} flex items-center gap-1 rounded font-medium text-destructive hover:bg-destructive/10`}
                title={status === 'U' ? t('git:item.deleteUntrackedTitle') : t('git:item.discardChangesTitle')}
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                {isMobile && <span>{status === 'U' ? t('git:item.deleteShort') : t('git:item.discardShort')}</span>}
              </button>
            )}

            <span
              className={`inline-flex h-5 w-5 items-center justify-center rounded border text-[11px] font-bold ${badgeClass}`}
              title={statusLabel}
            >
              {status}
            </span>
          </span>
        </div>
      </div>

      <div
        className={`overflow-hidden bg-muted/50 ${isExpanded && diff ? '' : 'hidden'
          }`}
      >
        <div className="flex items-center justify-between border-b border-border p-2">
          <span className="flex items-center gap-2">
            <span className={`inline-flex h-5 w-5 items-center justify-center rounded border text-[11px] font-bold ${badgeClass}`}>
              {status}
            </span>
            <span className="text-sm font-medium text-foreground">{statusLabel}</span>
          </span>
          {isMobile && (
            <button
              onClick={(event) => {
                event.stopPropagation();
                onToggleWrapText();
              }}
              className="text-sm text-muted-foreground transition-colors hover:text-foreground"
              title={wrapText ? t('git:item.switchToScroll') : t('git:item.switchToWrap')}
            >
              {wrapText ? t('git:item.scroll') : t('git:item.wrap')}
            </button>
          )}
        </div>

        <div className="max-h-96 overflow-y-auto">
          {diff && <GitDiffViewer diff={diff} isMobile={isMobile} wrapText={wrapText} />}
        </div>
      </div>
    </div>
  );
}
