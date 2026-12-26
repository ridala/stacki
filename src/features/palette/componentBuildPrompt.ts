import { agentTask } from '../../../shared/properties/agentTask';
import type { Translator } from '../../../shared/properties/i18n/messageRef';
import { agentTaskMessage, requestAgentTask } from '../../lib/agentTasks';

type Notify = (message: string, kind: 'success' | 'error') => void;

export function componentBuildPrompt(): string {
  return `Build one accessible Dialog for this Astro project using Vercel UI SDK. Make it insertable and editable in Stacki.

1. Read the project instructions, manifest, lockfile, Astro config, component root, existing shadcn setup, and installed SDK docs. Use the project's package manager and reuse compatible setup. The site needs the Astro React integration, compatible React and React DOM 19, and React types 19.2.10 or later. Use matching exact pins @ui-sdk/core@0.1.0-beta.17 and @ui-sdk/react@0.1.0-beta.17 in this project only.
2. If the package manager is ambiguous, React is missing or incompatible, or package policy blocks the pins, explain the issue and wait for a decision. Before any setup, show the proposed commands and changes to the manifest, lockfile, and config. Explain why the project needs each dependency and report its transitive cost and license. Ask for explicit approval and wait before installing or changing setup. Use the project's normal permissions. Keep Stacki's editor dependencies, the starter, and the existing shadcn base intact. The Dialog needs no runtime bridge, WebMCP, preview tooling, or extra packages by default.
3. Show the proposed file paths and recipe changes before writing. Keep unrelated files and existing instances intact. Put a plain .astro wrapper under the existing component root. Expose editable content through typed Astro props and a named slot. Preserve the project's styling tokens and scope the component styles. Put the Dialog trigger, popup, and shared state in one hydrated React island. Keep the server-rendered trigger, meaningful static page copy, headings, and real links in the initial HTML. Keep important page copy outside the closed Dialog. Preserve the layout, title, description, canonical URL, Open Graph, JSON-LD, robots, sitemap, site and base settings, and route status behavior.
4. Add a bounded insertion recipe in .stacki/components.json keyed by the wrapper's actual project-relative path. Use valid props and slots and keep Stacki markup out of Astro files. Run astro-studio check-project <project-directory> and fix missing paths, invalid slots, and recipe cycles. Run the project's Astro check and production build with its package manager. Compare raw HTML and the hydrated DOM. Check for duplicate canonicals and changed robots directives, title, or structured data. Check the accessible name, focus on open, Tab containment, Escape, focus return, and hydration warnings.
5. Verify discovery, insertion, editing props and slot content, save, undo, redo, and reopen in Stacki where available. Exercise the Dialog in preview on narrow screens, in light and dark themes, and in right-to-left layouts. Report the file diff, dependency changes, versions tested, exact validation results, and anything you could not verify. If work stops partway through, list the changes already made before retrying.`;
}

export async function requestBuildComponent(translate: Translator, notify: Notify): Promise<void> {
  const outcome = await requestAgentTask(
    agentTask({
      title: translate('palette.components.buildWithAI'),
      prompt: componentBuildPrompt(),
      delivery: 'draft',
      context: { files: [], nodeRefs: [], findingIds: [] },
    }),
  );
  if (outcome.tag === 'sent') {
    // The AI handler took the draft. Its generic outcome would say the prompt was sent.
    notify(translate('palette.components.buildWithAI.draftReady'), 'success');
    return;
  }
  const { message, kind } = agentTaskMessage(outcome, translate);
  notify(message, kind === 'error' ? 'error' : 'success');
}

export async function copyBuildComponent(translate: Translator, notify: Notify): Promise<void> {
  const prompt = componentBuildPrompt();
  // Studio has its own chat handler. The clipboard action leaves Studio's chat state alone.
  try {
    await navigator.clipboard.writeText(prompt);
  } catch (failure: unknown) {
    const reason = failure instanceof Error ? failure.message : String(failure);
    notify(translate('ui.handoff.failed', { reason }), 'error');
    return;
  }
  notify(translate('ui.handoff.copied'), 'success');
}
