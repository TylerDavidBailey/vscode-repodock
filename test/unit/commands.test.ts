import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('vscode', async () => (await import('./helpers/vscodeStub.js')).createVscodeStub());
vi.mock('../../src/core/scanner', () => ({ scanForRepos: vi.fn(() => Promise.resolve([])) }));
vi.mock('../../src/core/git', () => ({
  loadGitStates: vi.fn(() => Promise.resolve({ gitMissing: false })),
}));
// the repos here are paths that were never created, so the real check would call them all gone
vi.mock('../../src/core/paths', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/paths')>()),
  isMissingDirectory: vi.fn(),
}));

import { canonicalPathKey, isMissingDirectory } from '../../src/core/paths';
import { registerCommands } from '../../src/ext/commands';
import { getConfig } from '../../src/ext/settings';
import { PinStore } from '../../src/ext/pins';
import { RecencyStore } from '../../src/ext/recency';
import { RepoModel } from '../../src/ext/repoModel';
import type { TreeNode } from '../../src/ext/treeProvider';
import { fakeExtensionContext } from './helpers/extensionContext';
import { fakeMemento } from './helpers/memento';
import { absPath, makeRepo } from './helpers/repoFixture';
import { stubState as state } from './helpers/vscodeStub';

const repo = makeRepo({ path: '/srv/repos/alpha' });
const CODE = absPath('/srv/code');
const WORK = absPath('/srv/work');
// under $HOME on purpose: the picker shows tildify'd labels and feeds the choice back
// through expandPath, and neither step is observable with a path outside the home dir
const HOME_DIR = path.join(os.homedir(), 'code');
const HOME_LABEL = '~' + path.sep + 'code';
const element: TreeNode = { kind: 'repo', repo, label: 'alpha', children: [] };

let rebuildViews: Mock<() => void>;
let recency: RecencyStore;
let pins: PinStore;
let refresh: Mock<() => Promise<void>>;

/** Invokes a registered command the way VS Code would, with the clicked element. */
function run(command: string, ...args: unknown[]): Promise<unknown> {
  const handler = state.commands.get(command);
  if (!handler) throw new Error(`command ${command} is not registered`);
  return Promise.resolve((handler as (...a: unknown[]) => unknown)(...args));
}

/** Arguments of the last `executeCommand` call for `command`, or undefined if never called. */
function lastExecute(command: string): unknown[] | undefined {
  const calls = state.executeCommand.mock.calls.filter((call) => call[0] === command);
  return calls.at(-1)?.slice(1);
}

beforeEach(() => {
  state.reset();
  vi.mocked(isMissingDirectory).mockResolvedValue(false);
  recency = new RecencyStore(fakeMemento());
  pins = new PinStore(fakeMemento());
  refresh = vi.fn(() => Promise.resolve());
  rebuildViews = vi.fn();
  registerCommands(fakeExtensionContext(), {
    model: new RepoModel(),
    recency,
    pins,
    refresh,
    rebuildViews,
  });
});

describe('opening a repository', () => {
  it('records the open and hands the folder to VS Code', async () => {
    await run('repodock.open', element);

    // recency is keyed canonically, which folds drive-letter case on Windows
    expect([...recency.all().keys()]).toEqual([canonicalPathKey(repo.path)]);
    const [uri, options] = lastExecute('vscode.openFolder') ?? [];
    expect((uri as { fsPath: string }).fsPath).toBe(repo.path);
    expect(options).toEqual({ forceNewWindow: false });
  });

  it('re-renders the views, so the recent order moves in a window that stays open', async () => {
    await run('repodock.openInNewWindow', element);
    expect(rebuildViews).toHaveBeenCalledTimes(1);
  });

  it('does nothing for a folder row or no row at all', async () => {
    const folder: TreeNode = {
      kind: 'folder',
      path: CODE,
      label: 'code',
      isRoot: true,
      children: [],
    };
    await run('repodock.open', folder);
    await run('repodock.open');
    expect(lastExecute('vscode.openFolder')).toBeUndefined();
    expect(recency.all().size).toBe(0);
  });

  it('honours the openInNewWindow setting, read live rather than cached', async () => {
    await run('repodock.open', element);
    expect(lastExecute('vscode.openFolder')?.[1]).toEqual({ forceNewWindow: false });

    state.config.set('openInNewWindow', true);
    await run('repodock.open', element);
    expect(lastExecute('vscode.openFolder')?.[1]).toEqual({ forceNewWindow: true });
  });

  it('overrides that setting for the explicit open commands', async () => {
    state.config.set('openInNewWindow', true);
    await run('repodock.openInCurrentWindow', element);
    // not `forceNewWindow: false`, which `window.openFoldersInNewWindow: on` overrides
    expect(lastExecute('vscode.openFolder')?.[1]).toEqual({ forceReuseWindow: true });

    state.config.set('openInNewWindow', false);
    await run('repodock.openInNewWindow', element);
    expect(lastExecute('vscode.openFolder')?.[1]).toEqual({ forceNewWindow: true });
  });
});

describe('opening a repository that is no longer on disk', () => {
  beforeEach(() => {
    vi.mocked(isMissingDirectory).mockResolvedValue(true);
  });

  it.each(['repodock.open', 'repodock.openInCurrentWindow', 'repodock.openInNewWindow'])(
    '%s says so instead of handing VS Code a missing folder',
    async (command) => {
      await run(command, element);

      expect(lastExecute('vscode.openFolder')).toBeUndefined();
      expect(state.showWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining('could not open alpha'),
      );
    },
  );

  it.each([
    'repodock.openInTerminal',
    'repodock.addToWorkspace',
    'repodock.revealInFinder',
    'repodock.revealInFileExplorer',
  ])('%s says so too, before VS Code can put the raw path in a message', async (command) => {
    await run(command, element);

    expect(state.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('could not open alpha'),
    );
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(state.terminals).toHaveLength(0);
    expect(state.updateWorkspaceFolders).not.toHaveBeenCalled();
    expect(lastExecute('revealFileInOS')).toBeUndefined();
  });

  it('shows a name that is written as a command link as text, never as a link', async () => {
    const name = '[Click me](command:workbench.action.closeWindow)';
    const hostile = makeRepo({ path: `/srv/repos/${name}` });
    await run('repodock.open', { kind: 'repo', repo: hostile, label: name, children: [] });

    const [message] = state.showWarningMessage.mock.calls.at(-1) ?? [];
    expect(message).toContain('Click me');
    expect(message).not.toContain('](');
  });

  it('does not record the repo as opened, which would sort it to the top', async () => {
    await run('repodock.open', element);
    expect(recency.all().size).toBe(0);
  });

  it('rescans, so the stale row leaves the tree', async () => {
    await run('repodock.open', element);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe('switching layout in a window updated without a reload', () => {
  beforeEach(() => {
    // the window still holds a schema from before 1.3.0, which added repodock.layout
    state.unregisteredKeys.add('layout');
  });

  it.each(['repodock.showRecent', 'repodock.showFolders'])(
    "%s offers a reload instead of failing with the editor's error",
    async (command) => {
      await expect(run(command)).resolves.toBeUndefined();

      expect(state.showWarningMessage).toHaveBeenCalledWith(
        'RepoDock was updated. Reload the window to finish the update, then switch layouts.',
        'Reload Window',
      );
      expect(state.config.has('layout')).toBe(false);
    },
  );

  it('reloads the window when the user takes the offer', async () => {
    state.showWarningMessage.mockResolvedValue('Reload Window');
    await run('repodock.showRecent');
    expect(lastExecute('workbench.action.reloadWindow')).toBeDefined();
  });

  it('leaves the window alone when the user dismisses the offer', async () => {
    state.showWarningMessage.mockResolvedValue(undefined);
    await run('repodock.showRecent');
    expect(lastExecute('workbench.action.reloadWindow')).toBeUndefined();
  });

  it('switches without a prompt once the window knows the setting', async () => {
    state.unregisteredKeys.clear();
    await run('repodock.showRecent');
    expect(state.config.get('layout')).toBe('recent');
    expect(state.showWarningMessage).not.toHaveBeenCalled();
  });
});

describe('pinning', () => {
  it('pins without ever unpinning', async () => {
    // the menu only offers Pin on an unpinned row, but the contextValue it keys off can
    // be stale (another window pinned it, or the row has not re-rendered yet), so a second
    // Pin must be a no-op rather than silently undoing the first
    await run('repodock.pinRepo', element);
    expect(pins.isPinned(repo.path)).toBe(true);
    await run('repodock.pinRepo', element);
    expect(pins.isPinned(repo.path)).toBe(true);
  });

  it('unpins without ever pinning', async () => {
    // the mirror image: a stale -pinned contextValue or a programmatic executeCommand
    // must not turn Unpin into a pin
    await run('repodock.unpinRepo', element);
    expect(pins.isPinned(repo.path)).toBe(false);

    await pins.pin(repo.path);
    await run('repodock.unpinRepo', element);
    expect(pins.isPinned(repo.path)).toBe(false);
  });

  it('re-renders every view after either command', async () => {
    await run('repodock.pinRepo', element);
    await run('repodock.unpinRepo', element);
    expect(rebuildViews).toHaveBeenCalledTimes(2);
  });
});

describe('removing a folder', () => {
  it('does not prompt when no folders are configured', async () => {
    await run('repodock.removeFolder');
    expect(state.showQuickPick).not.toHaveBeenCalled();
  });

  it('offers the configured folders by their display form', async () => {
    state.config.set('directories', [HOME_DIR, WORK]);
    state.showQuickPick.mockResolvedValue(undefined);

    await run('repodock.removeFolder');

    // the home-relative one is shown tildified, the outside one unchanged
    expect(state.showQuickPick).toHaveBeenCalledWith([HOME_LABEL, WORK], {
      placeHolder: 'Remove a folder from RepoDock',
    });
  });

  it('removes the picked folder, expanding the display form back to a path', async () => {
    state.config.set('directories', [HOME_DIR, WORK]);
    // the picker hands back the label it displayed, which is the ~ form
    state.showQuickPick.mockResolvedValue(HOME_LABEL);

    await run('repodock.removeFolder');

    expect(state.config.get('directories')).toEqual([WORK]);
  });

  it('writes nothing when the picker is cancelled', async () => {
    state.config.set('directories', [CODE]);
    state.showQuickPick.mockResolvedValue(undefined);

    await run('repodock.removeFolder');

    expect(state.config.get('directories')).toEqual([CODE]);
  });
});

describe('settings-writing commands', () => {
  it('hides a repo by appending it to hiddenRepos', async () => {
    await run('repodock.hideRepo', element);
    expect(state.config.get('hiddenRepos')).toEqual([repo.path]);
  });

  it('unhides everything by clearing the setting', async () => {
    state.config.set('hiddenRepos', [repo.path]);
    await run('repodock.unhideAll');
    expect(state.config.has('hiddenRepos')).toBe(false);
  });

  it('unhides repos hidden by a workspace-level setting too', async () => {
    // a workspace value shadows the global one, so clearing global alone would leave
    // every repo hidden and the command looking like it did nothing
    state.workspaceConfig.set('hiddenRepos', [repo.path]);
    await run('repodock.unhideAll');
    expect(getConfig().hiddenRepos).toEqual([]);
  });

  it('records a hidden repo in the workspace list when that list is in effect', async () => {
    state.workspaceConfig.set('hiddenRepos', []);
    await run('repodock.hideRepo', element);
    expect(getConfig().hiddenRepos).toEqual([repo.path]);
  });
});

describe('operating-system commands', () => {
  it('opens a terminal in the repository directory', async () => {
    await run('repodock.openInTerminal', element);
    expect(state.terminals).toHaveLength(1);
    expect(state.terminals[0]).toMatchObject({ name: repo.name, cwd: repo.path });
    expect(state.terminals[0]?.show).toHaveBeenCalled();
  });

  it('copies the repository path to the clipboard', async () => {
    await run('repodock.copyPath', element);
    expect(state.clipboard.writeText).toHaveBeenCalledWith(repo.path);
  });

  it('reveals in the OS file manager under either platform name', async () => {
    await run('repodock.revealInFinder', element);
    await run('repodock.revealInFileExplorer', element);
    const reveals = state.executeCommand.mock.calls.filter((call) => call[0] === 'revealFileInOS');
    expect(reveals).toHaveLength(2);
    expect((reveals[0]?.[1] as { fsPath: string }).fsPath).toBe(repo.path);
  });

  it('appends the repository to the workspace after the existing folders', async () => {
    state.workspaceFolders = [{ uri: { fsPath: '/other' } }, { uri: { fsPath: '/another' } }];
    state.updateWorkspaceFolders.mockReturnValue(true);
    await run('repodock.addToWorkspace', element);

    const [start, deleteCount, added] = state.updateWorkspaceFolders.mock.calls[0] ?? [];
    expect([start, deleteCount]).toEqual([2, 0]);
    expect((added as { uri: { fsPath: string } }).uri.fsPath).toBe(repo.path);
    expect(state.showInformationMessage).not.toHaveBeenCalled();
    expect(state.showWarningMessage).not.toHaveBeenCalled();
  });

  it('appends at index 0 when no workspace is open', async () => {
    state.updateWorkspaceFolders.mockReturnValue(true);
    await run('repodock.addToWorkspace', element);
    expect(state.updateWorkspaceFolders).toHaveBeenCalledWith(0, 0, expect.anything());
  });

  it('says so instead of asking VS Code when the repo is already a workspace folder', async () => {
    // updateWorkspaceFolders rejects a duplicate folder by returning false, and the
    // explorer does not change, so without a message the command looks broken
    state.workspaceFolders = [{ uri: { fsPath: repo.path.toUpperCase() } }];
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin' }); // case-insensitive match
    try {
      await run('repodock.addToWorkspace', element);
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
    }
    expect(state.updateWorkspaceFolders).not.toHaveBeenCalled();
    expect(state.showInformationMessage).toHaveBeenCalledWith(
      `${repo.name} is already a folder in this workspace.`,
    );
  });

  it('warns when VS Code refuses the change', async () => {
    state.updateWorkspaceFolders.mockReturnValue(false);
    await run('repodock.addToWorkspace', element);
    expect(state.showWarningMessage).toHaveBeenCalledWith(
      `RepoDock could not add ${repo.name} to the workspace.`,
    );
  });
});

describe('refresh', () => {
  it('delegates to the wrapper that sets the scanning context', async () => {
    await run('repodock.refresh');
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe('commands invoked without a tree element', () => {
  // reachable via executeCommand; the palette hides all of these
  const elementCommands = [
    'repodock.open',
    'repodock.openInCurrentWindow',
    'repodock.openInNewWindow',
    'repodock.pinRepo',
    'repodock.unpinRepo',
    'repodock.openInTerminal',
    'repodock.addToWorkspace',
    'repodock.copyPath',
    'repodock.revealInFinder',
    'repodock.revealInFileExplorer',
    'repodock.hideRepo',
  ];

  it.each(elementCommands)('%s does nothing', async (command) => {
    await expect(run(command, undefined)).resolves.toBeUndefined();
    expect(state.executeCommand).not.toHaveBeenCalled();
    expect(state.config.size).toBe(0);
    expect(state.terminals).toHaveLength(0);
    expect(state.clipboard.writeText).not.toHaveBeenCalled();
    expect(state.updateWorkspaceFolders).not.toHaveBeenCalled();
  });
});

describe('folder management commands', () => {
  it('adds the folders picked from the open dialog', async () => {
    state.showOpenDialog.mockResolvedValue([{ fsPath: CODE }]);
    await run('repodock.addFolder');
    expect(state.config.get('directories')).toEqual([CODE]);
  });

  it('adds nothing when the dialog is cancelled', async () => {
    state.showOpenDialog.mockResolvedValue(undefined);
    await run('repodock.addFolder');
    expect(state.config.has('directories')).toBe(false);
  });

  it('shows the folder manager', async () => {
    await run('repodock.manageFolders');
    expect(state.quickPick?.show).toHaveBeenCalled();
  });
});
