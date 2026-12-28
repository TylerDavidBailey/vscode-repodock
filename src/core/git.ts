import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createLimiter } from './limit';
import type { GitState } from './types';

const MAX_CONCURRENT_GIT = 8;
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

const gitLimit = createLimiter(MAX_CONCURRENT_GIT);

/**
 * Passed to every git call, ahead of the subcommand. RepoDock runs git in every repository
 * under the scanned folders without the user opening any of them, and a repository's own
 * config is not trustworthy: one unpacked from an archive, or sitting on a shared drive,
 * carries whatever `.git/config` its author wrote. Git runs programs named in that config
 * during an ordinary `git status`, so each route is closed here:
 *
 * - `core.fsmonitor` names a program git runs to ask which files changed. Empty turns it
 *   off, and stops `core.fsmonitor=true` from leaving a daemon running per repository.
 * - `core.hooksPath` is pointed at nothing, so no hook script can run. Git 2.54 added hooks
 *   defined in config (`hook.<name>.command`), which this does not cover. The only one
 *   `git status` can reach fires on an index write, which `gitEnvironment` turns off.
 * - Two settings only Microsoft's fork of git knows. `core.virtualFilesystem` names a program
 *   to ask which files are present, and is off when empty. `core.useGvfsHelper` fetches
 *   missing objects in a way that skips every guard in `gitEnvironment`, and runs the
 *   repository's `credential.helper` when the server asks for a login.
 * - `--no-pager` keeps `core.pager` out of it.
 *
 * `gitEnvironment` closes the fetch route, which config alone cannot. Filter drivers are
 * the remaining route and need the repository's config to be read first: see
 * `untrustedFilterOverrides`.
 */
const HARDENING_ARGS: readonly string[] = [
  '--no-pager',
  '-c',
  'core.fsmonitor=',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.virtualFilesystem=',
  '-c',
  'core.useGvfsHelper=false',
];

/**
 * The variables that tie git to one repository, as `git rev-parse --local-env-vars` lists
 * them. An editor started by git (`core.editor = code --wait`, a hook) inherits the ones
 * for the repository it was started from, and `GIT_DIR` or `GIT_INDEX_FILE` would then
 * answer for that repository in every other one. The two that carry `-c` settings are left
 * out, as git itself leaves them when it moves on to a submodule: they are the user's own.
 */
const REPOSITORY_VARIABLES: ReadonlySet<string> = new Set([
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_DIR',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
]);

/**
 * A transport name no repository can have. Whatever `GIT_ALLOW_PROTOCOL` holds is allowed,
 * and a repository's config can name any transport, the empty one included
 * (`remote.<name>.vcs`), for git to run as `git-remote-<name>`. So the only value that
 * allows nothing is one the repository's author could not have guessed.
 */
const NO_PROTOCOL = `none-${randomUUID()}`;

/**
 * The directory git must not look above when it searches for the repository. Git resolves
 * symlinks in it before following the `..`, so for a scan root that is itself a symlink this
 * is the parent of the folder it points to, which is what git compares. Windows follows the
 * `..` first, so such a link to a folder with a broken `.git` can still show the repository
 * around it there. Resolving the path here instead would have no time limit, and a dead
 * network drive would block it for good.
 */
const ceilingDirectory = (repoPath: string): string => `${repoPath}${path.sep}..`;

/** The environment every git call runs in: the editor's own, plus what keeps git passive. */
function gitEnvironment(repoPath: string): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env)
    .filter(([name]) => !REPOSITORY_VARIABLES.has(name))
    .map(([name, value = '']): [string, string] => [
      name,
      // Windows spells it `Path`. Git runs in the repository, so a relative entry would
      // have it find its helpers, and the user's own filters, among the repository's files.
      name.toUpperCase() === 'PATH'
        ? absoluteEntries(value, process.platform).join(path.delimiter)
        : value,
    ]);
  return {
    ...Object.fromEntries(inherited),
    // Keeps git from looking above the repository. The scanner lists a folder for having a
    // `.git` entry, and when that entry is empty or broken git would walk up and report
    // the state of whichever repository contains the folder.
    GIT_CEILING_DIRECTORIES: ceilingDirectory(repoPath),
    // Refuses every transport. A repository can declare itself a partial clone, and git
    // then fetches a missing object on demand, through `core.sshCommand`,
    // `remote.<name>.uploadpack`, or an `ext::` URL, all of them shell commands. This is a
    // variable because it beats every config setting: a repository that sets
    // `protocol.<name>.allow` itself overrides `-c protocol.allow=never`.
    GIT_ALLOW_PROTOCOL: NO_PROTOCOL,
    // `git status` refreshes the index by default, taking `.git/index.lock` while it
    // does. This runs in the background on every window focus across every repo, so
    // it would race the user's own git commands and fail them with "index.lock
    // exists". Skipping the optional refresh reads the same status without the lock
    // (the same setting VS Code's built-in git extension uses). Not writing the index
    // also means the post-index-change hook has nothing to fire on, whether it is a
    // script or defined in the repository's config.
    GIT_OPTIONAL_LOCKS: '0',
    // Microsoft's fork of git runs a hook before and after every command, and takes this to
    // mean one is running already. `core.hooksPath` does not cover a hook defined in config.
    COMMAND_HOOK_LOCK: 'true',
    // newer gits take this and do not try the fetch at all
    GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
}

/** The file names an executable can have on a platform, in the order to try them. */
export function executableNames(name: string, platform: NodeJS.Platform): string[] {
  // Only what can be started without a shell. A `.cmd` or `.bat` wrapper needs one, and
  // a shell would reopen the argument-quoting problems `execFile` exists to avoid.
  return platform === 'win32' ? [`${name}.exe`, `${name}.com`] : [name];
}

/**
 * The entries of a `PATH` value that do not depend on the current directory. An empty entry
 * means the current directory, and a trailing `:` is enough to have one.
 */
function absoluteEntries(searchPath: string, platform: NodeJS.Platform): string[] {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  return searchPath
    .split(pathApi.delimiter)
    .filter((entry) => pathApi.isAbsolute(unquoted(entry, platform)));
}

/** Windows allows a `PATH` entry to be wrapped in quotes. */
function unquoted(entry: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? entry.replace(/^"(.*)"$/, '$1') : entry;
}

/**
 * Finds an executable on `searchPath` and returns its absolute path, or undefined.
 *
 * Git is started by this absolute path, never by the bare name `git`. Handed a bare name,
 * Windows looks in the process's current directory before `PATH`, and VS Code's current
 * directory can be a folder the user opened, so a `git.exe` dropped into a project would
 * run in place of the real one. POSIX does the same for an empty or relative `PATH` entry,
 * so those are skipped.
 */
export async function resolveExecutable(
  name: string,
  searchPath: string | undefined = process.env.PATH,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  for (const entry of absoluteEntries(searchPath ?? '', platform)) {
    const directory = unquoted(entry, platform);
    for (const fileName of executableNames(name, platform)) {
      const candidate = pathApi.join(directory, fileName);
      try {
        // X_OK is what POSIX needs; Windows has no such bit and answers for existence
        await fs.access(candidate, fs.constants.X_OK);
        if ((await fs.stat(candidate)).isFile()) return candidate;
      } catch {
        // not here; try the next candidate
      }
    }
  }
  return undefined;
}

/**
 * Parses `git status --porcelain=v2 --branch` output.
 * Header lines: `# branch.head <name>`, `# branch.oid <sha>`, `# branch.ab +<ahead> -<behind>`.
 * Entry lines: `1`/`2` changed, `u` unmerged, `?` untracked.
 */
export function parsePorcelainV2(output: string): GitState {
  const state: GitState = {
    branch: '',
    detached: false,
    changes: 0,
    untracked: 0,
    ahead: 0,
    behind: 0,
    hasUpstream: false,
  };
  let oid = '';

  for (const line of output.split('\n')) {
    if (line.startsWith('# branch.head ')) {
      state.branch = line.slice('# branch.head '.length).trim();
    } else if (line.startsWith('# branch.oid ')) {
      oid = line.slice('# branch.oid '.length).trim();
    } else if (line.startsWith('# branch.ab ')) {
      const match = /^# branch\.ab \+(\d+) -(\d+)$/.exec(line.trim());
      if (match) {
        state.ahead = Number(match[1]);
        state.behind = Number(match[2]);
        state.hasUpstream = true;
      }
    } else if (/^[12u] /.test(line)) {
      state.changes++;
    } else if (line.startsWith('? ')) {
      state.untracked++;
    }
  }

  if (state.branch === '(detached)') {
    state.detached = true;
    state.branch = oid === '(initial)' ? oid : oid.slice(0, 7);
  }
  return state;
}

interface GitStatusResult {
  state?: GitState;
  /** True when the git executable itself could not be found. */
  gitMissing: boolean;
  /** True when git was killed by our timeout. Transient: the repo itself may be fine. */
  timedOut: boolean;
}

const FAILED: GitStatusResult = { gitMissing: false, timedOut: false };

interface GitRun {
  stdout: string;
  /** The exit status, or undefined when git ran to a clean exit or never started. */
  exitCode?: number;
  /** Set when git did not produce a usable result at all. */
  failure?: GitStatusResult;
}

/** Runs git once in a repository with the hardening applied. Never rejects. */
function runGit(git: string, repoPath: string, args: readonly string[]): Promise<GitRun> {
  return new Promise((resolve) => {
    try {
      execFile(
        git,
        [...HARDENING_ARGS, '-C', repoPath, ...args],
        { timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER_BYTES, env: gitEnvironment(repoPath) },
        (error: Error | null, stdout: string) => {
          if (!error) {
            resolve({ stdout });
            return;
          }
          const { code, killed } = error as { code?: number | string; killed?: boolean };
          if (killed === true) {
            resolve({ stdout, failure: { gitMissing: false, timedOut: true } });
          } else if (typeof code === 'number') {
            resolve({ stdout, exitCode: code });
          } else {
            resolve({ stdout, failure: { gitMissing: code === 'ENOENT', timedOut: false } });
          }
        },
      );
    } catch {
      // Node throws here, rather than calling back, for a command line longer than the
      // system allows. A filter name of a few hundred kilobytes in one repository's config
      // is enough, and must cost that repository its status, not every other one theirs.
      resolve({ stdout: '', failure: FAILED });
    }
  });
}

/**
 * The failure to report when git would answer for a repository around `repoPath`, or
 * undefined when it answers for the one asked about. `GIT_CEILING_DIRECTORIES` sees to that
 * on its own, except for a path holding the character that separates the entries of that
 * list, which has no escape.
 */
async function outerRepositoryFailure(
  git: string,
  repoPath: string,
): Promise<GitStatusResult | undefined> {
  if (!repoPath.includes(path.delimiter)) return undefined;
  // Fails unless this `.git` is a repository, or a file pointing to one, and git then never
  // looks further up. Where the working tree starts says less: `core.worktree` can move it.
  const own = path.join(repoPath, '.git');
  const run = await runGit(git, repoPath, ['rev-parse', '--resolve-git-dir', own]);
  if (run.failure) return run.failure;
  return run.exitCode === undefined ? undefined : FAILED;
}

/** Git exits with this for an option it does not know, here `--show-scope` before 2.26. */
const EXIT_USAGE = 129;

/** Config scopes written by the user or the machine's administrator, not by a repository. */
const TRUSTED_SCOPES = new Set(['system', 'global', 'command']);

/**
 * Whether `-c filter.<name>.clean=` reaches the driver of that name. When it does not, the
 * driver stays live, so giving up on the repository is the only safe answer:
 *
 * - `-c key=value` splits at the first '=', so a name holding one is cut short.
 * - A name that is not valid UTF-8 was decoded with replacement characters, and the
 *   override would name a different driver.
 * - An empty name is a driver git runs for a bare `filter=` attribute. Nothing legitimate
 *   uses one, so it is refused rather than relying on every git accepting `filter..clean`.
 */
function isOverridableName(name: string): boolean {
  return name !== '' && !/[=\n\uFFFD]/.test(name);
}

/**
 * Matches a line that sets something which steers Git LFS. The user's own LFS driver stays
 * live, and takes two dangerous settings from the repository's config:
 * `lfs.extension.<name>.clean`, a shell command to run on each file, and `lfs.storage`, the
 * directory to write a copy of each file to.
 *
 * Every line of the value is searched as well as the key: Git LFS before 3.5 or so reads the
 * config as plain lines, so a line inside any setting's value can be a setting of its own.
 * Git LFS before 2.4 or so lowercases keys, which turns `İ` into a plain `i`, so that
 * spelling counts too. No other character outside ASCII becomes a letter of these names.
 *
 * Meant for one line at a time. With the `m` flag `^` also matches after a carriage return,
 * and a value full of those would take quadratic time on the extension host's only thread.
 */
const LFS_STEERING_LINE = /^lfs\.(?:extens[i\u0130]on\.|storage(?:=|$))/i;

/** Whether a `key\nvalue` config entry steers Git LFS. See `LFS_STEERING_LINE`. */
const steersLfs = (entry: string): boolean =>
  entry.split('\n').some((line) => LFS_STEERING_LINE.test(line));

/**
 * The `-c` arguments that switch off every filter driver a repository defines for itself,
 * or a failure when that cannot be established.
 *
 * A filter driver (`filter.<name>.clean` or `.process`) is a shell command git runs on a
 * file's content, and `git status` runs it on any file whose timestamp differs from the
 * index. Which files get which driver is set by `.gitattributes` inside the repository, so
 * a repository that defines a driver in its own config has a command run on every status.
 * There is no switch for filters as a whole: each driver has to be blanked by name, so the
 * config is read first, with `git config`, which runs nothing.
 *
 * Drivers from the user's own global or system config are left alone. Those are programs
 * the user installed, such as Git LFS, and blanking them would report every LFS file as
 * modified. A repository that sets LFS up in its own config (`git lfs install --local`) is
 * indistinguishable from a hostile one, so its driver is blanked and such a file can be
 * counted as changed when only its timestamp moved. The same goes for every driver, the
 * user's own included, in a repository whose config steers Git LFS.
 */
async function untrustedFilterOverrides(
  git: string,
  repoPath: string,
): Promise<{ args: string[] } | { failure: GitStatusResult }> {
  const list = ['--includes', '-z', '--list'];
  let run = await runGit(git, repoPath, ['config', '--show-scope', ...list]);
  let hasScopes = true;
  if (run.exitCode === EXIT_USAGE) {
    // a git too old to say where a setting came from: treat every driver as untrusted
    run = await runGit(git, repoPath, ['config', ...list]);
    hasScopes = false;
  }
  if (run.failure) return { failure: run.failure };
  if (run.exitCode !== undefined) return { failure: FAILED };

  const fields = run.stdout.split('\0').filter((field) => field !== '');
  const trusted: string[] = [];
  const untrusted: string[] = [];
  for (let index = 0; index < fields.length; index += hasScopes ? 2 : 1) {
    const isTrusted = hasScopes && TRUSTED_SCOPES.has(fields[index] ?? '');
    (isTrusted ? trusted : untrusted).push(fields[index + (hasScopes ? 1 : 0)] ?? '');
  }
  if (untrusted.some(steersLfs)) untrusted.push(...trusted);

  const drivers = new Set<string>();
  for (const entry of untrusted) {
    const [key = ''] = entry.split('\n', 1);
    if (!key.startsWith('filter.')) continue;
    // `filter.<name>.<variable>`, where the name can hold dots and any other character, so
    // it is cut out by position: a pattern's `.` stops at characters such as U+2028.
    const nameStart = 'filter.'.length;
    const nameEnd = key.lastIndexOf('.');
    if (nameEnd < nameStart) continue; // `filter.<variable>`, which defines no driver
    const name = key.slice(nameStart, nameEnd);
    if (!isOverridableName(name)) return { failure: FAILED };
    drivers.add(name);
  }
  // Every git that reports scopes keeps the case of a name in `-c`. Some from before 2017
  // lowercase it, and would blank `evil` while `Evil` stays live, so an old git is asked.
  if (!hasScopes && [...drivers].some((name) => /[A-Z]/.test(name))) {
    // random, because the repository's own config can answer for this key too
    const answer = randomUUID();
    const probe = ['-c', `repodock.Case.kept=${answer}`, 'config', '--get', 'repodock.Case.kept'];
    const { stdout, failure } = await runGit(git, repoPath, probe);
    if (failure) return { failure };
    if (stdout.trim() !== answer) return { failure: FAILED };
  }

  return {
    args: [...drivers].flatMap((name) => [
      '-c',
      `filter.${name}.clean=`,
      '-c',
      `filter.${name}.smudge=`,
      '-c',
      `filter.${name}.process=`,
      // a driver marked required fails the whole status once its command is blank
      '-c',
      `filter.${name}.required=false`,
    ]),
  };
}

/**
 * Runs `git status` in one repository, never rejecting: every failure comes back as a
 * result with no `state`. The two failure modes worth telling apart are git not being
 * installed and our own timeout killing it, since only the latter is transient.
 */
function runGitStatus(git: string | undefined, repoPath: string): Promise<GitStatusResult> {
  if (git === undefined) return Promise.resolve({ gitMissing: true, timedOut: false });
  return gitLimit(async () => {
    const mismatch = await outerRepositoryFailure(git, repoPath);
    if (mismatch) return mismatch;
    const overrides = await untrustedFilterOverrides(git, repoPath);
    if ('failure' in overrides) return overrides.failure;
    const run = await runGit(git, repoPath, [
      ...overrides.args,
      'status',
      '--porcelain=v2',
      '--branch',
      '--untracked-files=normal',
      // Without this git runs a second `git status` inside each submodule, under that
      // submodule's own config. A submodule on a different commit still counts as a
      // change; uncommitted edits inside it do not.
      '--ignore-submodules=dirty',
    ]);
    if (run.failure) return run.failure;
    if (run.exitCode !== undefined) return FAILED;
    return { state: parsePorcelainV2(run.stdout), gitMissing: false, timedOut: false };
  });
}

/**
 * Reads the git state of a repository, or undefined when git fails (missing, corrupt repo).
 * Exposed for unit tests; the extension uses `loadGitStates` for the whole list at once.
 */
export async function readGitState(repoPath: string): Promise<GitState | undefined> {
  const git = await resolveExecutable('git');
  return (await runGitStatus(git, repoPath)).state;
}

/**
 * Loads git state for every path, calling `onResult` as each result arrives so the UI
 * can update incrementally. `timedOut` means git hit our timeout; the last known state
 * is still worth showing. Also reports whether the git executable was missing, so
 * callers can say why status is absent instead of failing silently.
 */
export async function loadGitStates(
  paths: string[],
  onResult: (path: string, state: GitState | undefined, timedOut: boolean) => void,
): Promise<{ gitMissing: boolean }> {
  let gitMissing = false;
  // found once per load rather than per repository, and again on the next load, so a git
  // installed while the editor is open is picked up without a restart
  const git = await resolveExecutable('git');
  await Promise.all(
    paths.map(async (repoPath) => {
      const result = await runGitStatus(git, repoPath);
      gitMissing ||= result.gitMissing;
      onResult(repoPath, result.state, result.timedOut);
    }),
  );
  return { gitMissing };
}
