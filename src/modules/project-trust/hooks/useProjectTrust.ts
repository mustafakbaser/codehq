import { useCallback, useSyncExternalStore } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { ProjectTrust, ProjectTrustView } from '@/shared/types';

// Shared by the chat notice and the sidebar's dialog, so a decision made in one
// shows in the other at once.
const viewsByProjectId = new Map<string, ProjectTrustView>();
// Counts decisions per project: an answer that was loading meanwhile is stale.
const decisionCounts = new Map<string, number>();
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const storeView = (view: ProjectTrustView) => {
  viewsByProjectId.set(view.projectId, view);
  listeners.forEach((listener) => listener());
};

/**
 * One project's trust decision and what its settings would bring in. `load` and
 * `decide` reject when the server refuses; the last known view stays.
 */
export function useProjectTrust(projectId: string | null) {
  const view = useSyncExternalStore(subscribe, () => (
    projectId ? viewsByProjectId.get(projectId) ?? null : null
  ));

  const load = useCallback(async () => {
    if (!projectId) {
      return;
    }
    const decisionCount = decisionCounts.get(projectId) ?? 0;
    const { data } = await readApiJson<{ data: ProjectTrustView }>(await api.projectTrust(projectId));
    if ((decisionCounts.get(projectId) ?? 0) === decisionCount) {
      storeView(data);
    }
  }, [projectId]);

  const decide = useCallback(async (trust: Exclude<ProjectTrust, 'undecided'>) => {
    if (!projectId) {
      return;
    }
    await readApiJson(await api.setProjectTrust(projectId, trust));
    decisionCounts.set(projectId, (decisionCounts.get(projectId) ?? 0) + 1);
    const current = viewsByProjectId.get(projectId);
    if (current) {
      storeView({ ...current, trust });
    }
  }, [projectId]);

  return { view, load, decide };
}
