import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import type { Project, ProjectTrust } from '@/shared/types';
import { useProjectTrust } from '@/modules/project-trust/hooks/useProjectTrust';

type ProjectTrustDialogProps = {
  /** The project being decided about; null keeps the dialog closed. */
  project: Pick<Project, 'projectId' | 'displayName' | 'fullPath'> | null;
  onClose: () => void;
};

/**
 * Asks whether a project's own Claude settings may be loaded, after listing what
 * they would do. Used by the sidebar module from a project row, and here by
 * ProjectTrustNotice when an undecided project is opened.
 *
 * Trusting needs a deliberate click: the list takes the opening focus, and
 * Escape or a click outside closes without deciding, which keeps them off.
 */
export default function ProjectTrustDialog({ project, onClose }: ProjectTrustDialogProps) {
  const { t } = useTranslation('common');
  const projectId = project?.projectId ?? null;
  const { view, load, decide } = useProjectTrust(projectId);
  // The failed request shown in the dialog, so it never closes as if it had worked.
  const [failure, setFailure] = useState<'load' | 'save' | null>(null);
  // Blocks a second decision while one is being stored.
  const [isSaving, setIsSaving] = useState(false);
  // What is listed must be what is there now, so trusting waits for this load.
  const [isLoaded, setIsLoaded] = useState(false);

  useEffect(() => {
    if (!projectId) {
      return undefined;
    }
    let isCurrent = true;
    setFailure(null);
    setIsLoaded(false);
    load().then(
      () => { if (isCurrent) setIsLoaded(true); },
      () => { if (isCurrent) setFailure('load'); },
    );
    return () => {
      isCurrent = false;
    };
  }, [projectId, load]);

  const save = async (trust: Exclude<ProjectTrust, 'undecided'>) => {
    setIsSaving(true);
    setFailure(null);
    try {
      await decide(trust);
      onClose();
    } catch {
      setFailure('save');
    } finally {
      setIsSaving(false);
    }
  };

  // Never an earlier load's list: only what this opening read is shown.
  const shown = isLoaded ? view : null;
  const isTrusted = shown?.trust === 'trusted';

  return (
    <Dialog open={project !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent aria-describedby="project-trust-description" className="p-5">
        <DialogTitle className="not-sr-only text-base font-semibold text-foreground">
          {t('projectTrust.title')}
        </DialogTitle>
        <p className="mt-1 break-all text-xs text-muted-foreground">{project?.fullPath}</p>
        <p id="project-trust-description" className="mt-3 text-sm text-muted-foreground">
          {t('projectTrust.description')}
        </p>

        {shown && (
          <p className="mt-3 text-sm font-medium text-foreground">{t(`projectTrust.state.${shown.trust}`)}</p>
        )}
        {/* Always there and focusable: the opening focus lands here, where Enter
            decides nothing, and the keyboard can scroll it. */}
        <div
          role="region"
          tabIndex={0}
          aria-label={t('projectTrust.contents')}
          aria-busy={!shown && !failure}
          className="mt-3 max-h-[40vh] min-h-12 overflow-y-auto rounded-lg border border-border bg-muted/30 p-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {shown && shown.files.length === 0 && shown.effects.length === 0 && (
            <p className="text-muted-foreground">{t('projectTrust.empty')}</p>
          )}
          {shown && shown.effects.length > 0 && (
            <ul className="space-y-2">
              {shown.effects.map((effect, index) => (
                <li key={`${index}-${effect.file}-${effect.name}`}>
                  <span className="text-xs text-muted-foreground">
                    {t(`projectTrust.effects.${effect.kind}`)} · {effect.file}
                  </span>
                  <code dir="ltr" className="block break-all font-mono text-xs text-foreground">
                    {effect.detail ? `${effect.name}: ${effect.detail}` : effect.name}
                  </code>
                </li>
              ))}
            </ul>
          )}
          {shown && shown.files.length > 0 && (
            <div className={shown.effects.length > 0 ? 'mt-3 border-t border-border pt-3' : undefined}>
              <p className="text-xs text-muted-foreground">{t('projectTrust.files')}</p>
              <ul className="mt-1">
                {shown.files.map((file) => (
                  <li key={file}>
                    <code dir="ltr" className="break-all font-mono text-xs text-foreground">{file}</code>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
        {shown?.isIncomplete && (
          <p className="mt-2 text-sm text-amber-800 dark:text-amber-300">{t('projectTrust.incomplete')}</p>
        )}

        {failure && (
          <p role="alert" className="mt-3 text-sm text-red-700 dark:text-red-400">
            {t(`projectTrust.errors.${failure}`)}
          </p>
        )}

        <div className="mt-5 flex flex-wrap justify-end gap-2">
          {isTrusted ? (
            <>
              <Button type="button" variant="outline" disabled={isSaving} onClick={() => void save('restricted')}>
                {t('projectTrust.stopTrusting')}
              </Button>
              <Button type="button" onClick={onClose}>{t('buttons.close')}</Button>
            </>
          ) : (
            <>
              <Button type="button" variant="outline" disabled={isSaving} onClick={() => void save('restricted')}>
                {t('projectTrust.continueWithout')}
              </Button>
              <Button type="button" disabled={isSaving || !shown} onClick={() => void save('trusted')}>
                {t('projectTrust.trust')}
              </Button>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
