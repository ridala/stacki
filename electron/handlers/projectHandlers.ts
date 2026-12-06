// The project IPC: opening and creating projects (from a dialog, the Astro
// template or a starter), and installing their dependencies.

import { trackInstall } from '../preview/installActivity';
import { gitErrorDetail } from '../git/git';
import { toRecord } from '../../shared/core/record';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { writeNewProjectDefaults } from '../project/newProjectDefaults';
import { writeFormatterScaffold } from '../project/formatting/formatterScaffoldWrite';
import { CREATE_FORMATTER_DEFAULT, type CreateFormatter } from '../../shared/properties/formatting/formatterRegistry';
import { createStarter, newSiteDirectory, runCreateCommand, startSiteHistory, STARTERS } from '../project/starter';
import { createHeroUIStarter } from '../project/herouiStarter';
import { createShadcnStarter, inspectShadcnPreset } from '../project/shadcnStarter';
import { ensureToolPath, run } from '../lib/nodeTools';
import { detectPackageManager, installArguments } from '../project/packageManager';
import { packageManagerLabel, type PackageManager } from '../../shared/properties/packageManager';
import type { IsSetupFrame, ProjectSetupAccess } from './projectSetupHandlers';
import type { MainHost } from './mainHost';
import { translateMain } from '../lib/mainLocale';
import { folderOpenChoice, siteFolderChoice } from '../project/folderOpen';
import { checkAstroCopyTarget, createAstroCopy } from '../project/astroCopyWrite';
import { ASTRO_COPY_LIMITS, type AstroCopyInstall, type AstroCopyReply, type SiteFolderChoice } from '../../shared/ipc/astroCopy';
import { err, ok } from '../../shared/core/result';

type RunCreation = <Reply>(create: () => Promise<Reply>) => Promise<Reply>;

export function registerProjectHandlers(
  host: Pick<MainHost, 'ipcMain' | 'send' | 'showOpenDialog'>,
  setup: ProjectSetupAccess,
  isSetupFrame: IsSetupFrame,
): void {
  // Every creation wizard reads the same log and progress channels. Refuse concurrent runs
  // before they can emit output or touch the chosen folder.
  let creating = false;
  const runCreation: RunCreation = async (create) => {
    if (creating) {
      throw new Error(translateMain('error.project.creationBusy'));
    }
    creating = true;
    try {
      return await create();
    } finally {
      creating = false;
      host.send('progress', PROGRESS_CLEARED);
    }
  };
  registerProjectCreateAstroHandlers(host, runCreation);
  registerProjectCreateStarterHandlers(host, runCreation);
  registerAstroCopyHandlers(host, setup, isSetupFrame, runCreation);
}

function registerProjectCreateAstroHandlers(
  { ipcMain, send, showOpenDialog }: Pick<MainHost, 'ipcMain' | 'send' | 'showOpenDialog'>,
  runCreation: RunCreation,
): void {
  // Runs the real `npm create astro@latest`, answering the questions the CLI
  // would ask interactively with the choices collected in the app's wizard.
  // Output is streamed to the renderer so the user sees the same progress the
  // terminal would show. The wizard names the site, so its folder is made here,
  // empty, and create-astro runs in it with "." as the target rather than
  // guessing a name.
  ipcMain.handle('project:createAstro', (_event, options) =>
    runCreation(async () => {
      const {
        parentPath,
        name,
        template = 'basics',
        install = true,
        git = true,
        ai = false,
        packageManager = 'npm',
        formatter = CREATE_FORMATTER_DEFAULT,
      } = options || {};
      const directory = newSiteDirectory(parentPath, name);
      ensureToolPath(); // npm is a Node shim — same PATH problem as astro
      if (install) {
        await requirePackageManager(packageManager);
      }
      fs.mkdirSync(directory);

      const args = [
        'create',
        'astro@latest',
        '.',
        '--',
        '--template',
        template,
        '--no-install', // Stacki installs, then makes the first commit (finishNewSite).
        '--no-git',
        ...(ai ? [] : ['--no-ai']),
        '--skip-houston',
        '--yes', // accept defaults for anything not covered above
      ];

      send('create:log', `> npm ${args.join(' ')}\n\n`);
      await runCreateAstroInNewFolder({ send }, directory, args);
      await finishNewSite({ send }, directory, {
        install,
        manager: packageManager,
        history: git,
        formatter,
        label: 'Astro', // i18n-ignore: the framework's name.
      });
      return { ok: true as const, installed: install, projectPath: directory };
    }),
  );

  // A folder to put a new project IN, rather than the project's own folder: the
  // starter arrives as a directory of its own, named by the user.
  ipcMain.handle('project:parentDialog', async () => {
    const result = await showOpenDialog({
      title: translateMain('dialog.open.siteTarget.title'),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths.length) {
      return { canceled: true as const };
    }
    return { canceled: false as const, parentPath: result.filePaths[0] };
  });
}

function registerProjectCreateStarterHandlers({ ipcMain, send }: Pick<MainHost, 'ipcMain' | 'send'>, runCreation: RunCreation): void {
  ipcMain.handle('project:inspectShadcnPreset', (_event, { preset }) => {
    ensureToolPath();
    return inspectShadcnPreset(preset);
  });
  // The staged generators finish installation and history before they publish the
  // project. Lumos installs and starts its history in the resulting folder.
  ipcMain.handle('project:createStarter', (_event, request) =>
    runCreation(async () => {
      ensureToolPath(); // npm and git are both on the PATH the Dock does not have
      const onLog = (text: string): void => send('create:log', text);
      if (request.starter === 'heroui') {
        return { ok: true, ...(await createHeroUIStarter(request, onLog)) };
      }
      if (request.starter === 'shadcn') {
        send('progress', { message: 'Creating the shadcn site…' });
        return { ok: true, ...(await createShadcnStarter(request, onLog)) };
      }
      const { starter = 'lumos', parentPath, name, packageManager = 'npm', formatter = CREATE_FORMATTER_DEFAULT } = request;
      await requirePackageManager(packageManager);
      const result = await createStarter({
        starter,
        parentPath,
        name,
        manager: packageManager,
        onLog,
      });
      const label = STARTERS[starter]?.label ?? starter;
      await finishNewSite({ send }, result.projectPath, {
        install: true,
        manager: packageManager,
        history: true,
        formatter,
        label,
      });
      return result;
    }),
  );
}

function registerAstroCopyHandlers(
  { ipcMain, send, showOpenDialog }: Pick<MainHost, 'ipcMain' | 'send' | 'showOpenDialog'>,
  setup: ProjectSetupAccess,
  isSetupFrame: IsSetupFrame,
  runCreation: RunCreation,
): void {
  // "Open from folder", File > Open Project and the recovery screen: an Astro project opens, sites inside the
  // folder are offered, a plain website is offered an Astro copy (shared/ipc/astroCopy.ts), and anything else
  // is said to be none of these.
  ipcMain.handle('project:openSiteDialog', async (event): Promise<SiteFolderChoice> => {
    const selection = isSetupFrame(event) ? setup.beginPicker() : undefined;
    const result = await showOpenDialog({
      title: translateMain('dialog.open.project.title'),
      properties: ['openDirectory'],
    });
    const directory = result.filePaths[0];
    if (result.canceled || directory === undefined) {
      return { kind: 'canceled' };
    }
    const choice = await siteFolderChoice(path.resolve(directory));
    if (selection !== undefined && isSetupFrame(event)) {
      if (choice.kind === 'astro') {
        setup.acceptPicker(selection, choice.projectPath);
      } else if (choice.kind === 'workspace') {
        setup.acceptPickerPaths(
          selection,
          choice.apps.map((app) => app.projectPath),
        );
      } else if (choice.kind === 'nestedSites') {
        const paths = choice.sites.map((site) => site.projectPath);
        setup.acceptPickerPaths(selection, choice.instead.kind === 'openFolder' ? [...paths, choice.folderPath] : paths);
      }
    }
    return choice;
  });
  // A folder dropped on the window: the renderer names it from the drag, and main decides what is there
  // (electron/project/folderOpen.ts) before it is opened, copied or refused like the dialog's choice.
  ipcMain.handle('project:inspectFolder', (_event, candidate) => folderOpenChoice(candidate));
  ipcMain.handle('project:checkAstroCopy', (_event, request) => checkAstroCopyTarget(normalizedRequest(request)));
  // The copy, then the steps every new site gets: Stacki's defaults, the install and a first commit.
  // A manager that is missing fails before any folder exists; a failed install keeps the finished copy
  // (opening it installs again) and says so.
  ipcMain.handle('project:createAstroCopy', (_event, input): Promise<AstroCopyReply> =>
    runCreation(async (): Promise<AstroCopyReply> => {
      const request = normalizedRequest(input);
      ensureToolPath(); // npm and git are both on the PATH the Dock does not have
      const manager = detectPackageManager(request.sourcePath);
      try {
        await requirePackageManager(manager);
      } catch {
        return err({ code: 'package-manager-missing', manager });
      }
      const onLog = (text: string): void => send('create:log', text);
      const made = await createAstroCopy(request, onLog);
      if (!made.ok) {
        return made;
      }
      const { projectPath, plan } = made.value;
      let install: AstroCopyInstall = { kind: 'done' };
      try {
        await finishNewSite({ send }, projectPath, { install: true, manager, history: true, formatter: 'keep', label: path.basename(request.sourcePath) });
      } catch (error: unknown) {
        send('progress', PROGRESS_CLEARED);
        install = { kind: 'failed', detail: error instanceof Error ? error.message : String(error) };
      }
      return ok({
        projectPath,
        pageCount: plan.pageCount,
        assetCount: plan.assetCount,
        keptAsFiles: plan.keptAsFiles.slice(0, ASTRO_COPY_LIMITS.reportPathsMax),
        keptAsFilesCount: plan.keptAsFiles.length,
        skippedCount: plan.skippedCount,
        install,
      });
    }),
  );
}

// The parsers check a path is absolute and normalized in shape; the platform's own rules decide here.
function normalizedRequest<Request extends { readonly sourcePath: string; readonly parentPath: string }>(request: Request): Request {
  if (path.resolve(request.sourcePath) !== request.sourcePath) {
    throw new Error('Astro copy: the original folder path is not normalized');
  }
  if (path.resolve(request.parentPath) !== request.parentPath) {
    throw new Error('Astro copy: the location path is not normalized');
  }
  return request;
}

export async function installDependencies({ send }: Pick<MainHost, 'send'>, directory: string, pm: PackageManager = detectPackageManager(directory)) {
  ensureToolPath(); // npm/pnpm/yarn are Node shims, and bun lives in ~/.bun/bin — same PATH problem as astro
  send('progress', { message: `Installing dependencies (${pm} install)…` });
  try {
    await trackInstall(() => run(pm, [...installArguments(pm)], directory, { timeout: 10 * 60 * 1000 }));
  } catch (error: unknown) {
    if (toRecord(error)?.['code'] === 'ENOENT') {
      throw new Error(`This project uses ${pm}, but ${pm} is not installed. Install it and try again.`);
    }
    throw new Error(`${pm} install failed: ${gitErrorDetail(error).slice(-400)}`);
  }
}

// A new site is only started when its manager can install it, so a missing one fails before
// any folder exists. On Windows a missing command fails without ENOENT, so any failure counts.
export async function requirePackageManager(manager: PackageManager): Promise<void> {
  try {
    await run(manager, ['--version'], os.homedir());
  } catch {
    // The message for the others offers npm, so npm needs one of its own.
    throw new Error(
      manager === 'npm' ? translateMain('error.project.npmMissing') : translateMain('error.project.managerMissing', { manager: packageManagerLabel(manager) }),
    );
  }
}

// The install comes first, so the site's first commit includes the lockfile. The site gets
// its history even when the install fails; the install error still reaches the wizard.
export async function finishNewSite(
  { send }: Pick<MainHost, 'send'>,
  directory: string,
  options: {
    readonly install: boolean;
    readonly manager: PackageManager;
    readonly history: boolean;
    /**
     * The formatter the wizard chose (docs/formatting.md), swapped in for any the template ships; `keep` for an Astro
     * copy, which keeps the original site's as it is (`none` would remove it).
     */
    readonly formatter: CreateFormatter | 'keep';
    readonly label: string;
  },
): Promise<void> {
  const onLog = (text: string): void => send('create:log', text);
  // Before the install, so the formatter's packages are installed and in the lockfile of the first commit.
  try {
    const scaffold = options.formatter === 'keep' ? undefined : writeFormatterScaffold(directory, options.formatter);
    if (scaffold !== undefined && 'skipped' in scaffold) {
      onLog(`\n(${scaffold.skipped})\n`);
    }
  } catch (error: unknown) {
    onLog(`\n(could not add the formatter: ${error instanceof Error ? error.message : String(error)})\n`);
  }
  // Before the first commit, so the site starts with its setting in its history.
  try {
    const defaults = writeNewProjectDefaults(directory);
    if (!defaults.written) {
      onLog(`\n(${defaults.reason})\n`);
    }
  } catch (error: unknown) {
    onLog(`\n(could not write the new-site settings: ${error instanceof Error ? error.message : String(error)})\n`);
  }
  try {
    if (options.install) {
      // A starter's npm lockfile would sit beside the chosen manager's own and misname it.
      if (options.manager !== 'npm') {
        fs.rmSync(path.join(directory, 'package-lock.json'), { force: true });
      }
      onLog(`\n> installing dependencies with ${packageManagerLabel(options.manager)}\n`);
      await installDependencies({ send }, directory, options.manager);
    }
  } finally {
    if (options.history) {
      await startSiteHistory(directory, options.label, onLog);
    }
  }
}

// Clears the progress line: no message (src/ipc/appBridge.ts, onAppProgress). IPC is
// a structured clone, which keeps the absent value.
export const PROGRESS_CLEARED = { message: undefined } as const;

// A run that wrote nothing leaves no folder behind, so Try again can reuse the
// name. Anything it did write stays for the user to inspect; nothing is deleted
// recursively.
async function runCreateAstroInNewFolder({ send }: Pick<MainHost, 'send'>, directory: string, args: readonly string[]): Promise<void> {
  try {
    await runCreateAstro({ send }, directory, args);
  } catch (error: unknown) {
    if (fs.readdirSync(directory).length === 0) {
      fs.rmdirSync(directory);
    }
    throw error;
  }
}

// The create-astro run itself, its output streamed to the wizard's log. It
// settles once the CLI exits and a package.json has landed in `directory`.
async function runCreateAstro({ send }: Pick<MainHost, 'send'>, directory: string, args: readonly string[]): Promise<void> {
  await runCreateCommand('npm', args, directory, (text) => send('create:log', text));
  if (!fs.existsSync(path.join(directory, 'package.json'))) {
    throw new Error('create-astro finished but no package.json appeared.');
  }
}
