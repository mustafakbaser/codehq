import { useCallback, useEffect, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { LLMProvider, Project } from '@/shared/types';
import ProjectTrustDialog from '@/modules/project-trust/ProjectTrustDialog';
import { useProjectTrust } from '@/modules/project-trust/hooks/useProjectTrust';

// Projects already asked about since the page loaded: closing the dialog without
// an answer must not bring it back on every tab switch. The notice stays.
const askedProjectIds = new Set<string>();

type ProjectTrustNoticeProps = {
  project: Project | null;
  provider: LLMProvider;
  /** Whether the chat is the tab on screen; a hidden one must not open a dialog. */
  isActive: boolean;
};

/**
 * Used by the chat module above its composer. Says that Claude runs without the
 * project's own settings, and asks once when the project was never decided on.
 * Projects that ship no Claude settings show nothing.
 */
export default function ProjectTrustNotice({ project, provider, isActive }: ProjectTrustNoticeProps) {
  const { t } = useTranslation('common');
  const isRelevant = provider === 'claude' && isActive;
  const projectId = isRelevant ? project?.projectId ?? null : null;
  const { view, load } = useProjectTrust(projectId);
  // The project whose dialog is open; keyed by id so switching projects closes it.
  const [openProjectId, setOpenProjectId] = useState<string | null>(null);

  useEffect(() => {
    // A failed load only hides the notice; the server keeps the settings off.
    load().catch(() => undefined);
  }, [load]);

  const hasSettings = view !== null && (view.files.length > 0 || view.isIncomplete);
  const shouldAsk = hasSettings && view.trust === 'undecided';

  useEffect(() => {
    if (shouldAsk && projectId && !askedProjectIds.has(projectId)) {
      askedProjectIds.add(projectId);
      setOpenProjectId(projectId);
    }
  }, [shouldAsk, projectId]);

  const close = useCallback(() => setOpenProjectId(null), []);

  if (!project || !projectId) {
    return null;
  }

  return (
    <>
      {hasSettings && view.trust !== 'trusted' && (
        <div className="mx-auto mb-2 flex chat-content-width flex-wrap items-center gap-x-2 gap-y-1 px-4 text-xs text-amber-800 dark:text-amber-300">
          <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="min-w-0">{t('projectTrust.notice')}</span>
          <button
            type="button"
            onClick={() => setOpenProjectId(projectId)}
            className="rounded font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t('projectTrust.review')}
          </button>
        </div>
      )}
      <ProjectTrustDialog project={openProjectId === projectId ? project : null} onClose={close} />
    </>
  );
}
