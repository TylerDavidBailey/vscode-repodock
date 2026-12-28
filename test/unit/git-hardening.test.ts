import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  executableNames,
  loadGitStates,
  readGitState,
  resolveExecutable,
} from '../../src/core/git';

/**
 * Every test here builds a repository whose own config tells git to run a program, the
 * way an unpacked archive or a folder on a shared drive could, and checks that reading
 * its status does not run it. The program only creates a marker file, so "did it run" is
 * "does the marker exist". Real git throughout: the point is what git itself does.
 *
 * POSIX only. The commands are shell one-liners, and the behavior under test is git's
 * handling of config, which does not differ by platform.
 */
const describePosix = process.platform === 'win32' ? describe.skip : describe;

let sandbox: string;
let marker: string;

const git = (repo: string, ...args: string[]) =>
  execFileSync('git', ['-C', repo, ...args], {
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });

/** A repository with one committed file, under the sandbox. */
async function makeRepo(name: string): Promise<string> {
  const repo = path.join(sandbox, name);
  await fs.mkdir(repo, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  await fs.writeFile(path.join(repo, 'tracked.txt'), 'content\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  return repo;
}

/**
 * Routes every file through the filter driver `driver` and backdates the tracked file, so
 * git cannot trust its cached state and has to run the driver to compare content.
 */
async function forceFilter(repo: string, driver: string | Buffer): Promise<void> {
  const line = Buffer.concat([Buffer.from('* filter='), Buffer.from(driver), Buffer.from('\n')]);
  await fs.writeFile(path.join(repo, '.gitattributes'), line);
  const longAgo = new Date('2001-01-01T00:00:00Z');
  await fs.utimes(path.join(repo, 'tracked.txt'), longAgo, longAgo);
}

/** Removes the tree HEAD points at, so reading the repository needs an object it lacks. */
async function dropHeadTree(repo: string): Promise<void> {
  const tree = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD^{tree}']).toString().trim();
  await fs.rm(path.join(repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));
}

/**
 * Runs `check` with a git that predates `GIT_NO_LAZY_FETCH`, which leaves only the protocol
 * setting to stop a fetch: a shim drops the variable before running the real git.
 */
async function withOldGit(check: () => Promise<void>): Promise<void> {
  const bin = path.join(sandbox, 'old-git');
  const real = await resolveExecutable('git');
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(
    path.join(bin, 'git'),
    `#!/bin/sh\nunset GIT_NO_LAZY_FETCH\nexec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  try {
    await check();
  } finally {
    vi.unstubAllEnvs();
  }
}

const didRun = () =>
  fs.access(marker).then(
    () => true,
    () => false,
  );

/** A shell command that creates the marker, then does `rest`. */
const trap = (rest: string) => `touch '${marker}'; ${rest}`;

describePosix('reading the status of a repository that carries its own config', () => {
  beforeAll(async () => {
    sandbox = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'repodock-hostile-')));
    marker = path.join(sandbox, 'RAN');
  }, 60_000);

  afterEach(async () => {
    await fs.rm(marker, { force: true });
  });

  afterAll(async () => {
    await fs.rm(sandbox, { recursive: true, force: true });
  });

  it('runs the trap when asked the way git is normally asked, or these tests prove nothing', async () => {
    const repo = await makeRepo('control');
    git(repo, 'config', 'core.fsmonitor', trap('false'));
    try {
      execFileSync('git', ['-C', repo, 'status', '--porcelain=v2'], { stdio: 'ignore' });
    } catch {
      // git's own verdict is beside the point; only the marker matters
    }
    expect(await didRun()).toBe(true);
  });

  it('does not run core.fsmonitor', async () => {
    const repo = await makeRepo('fsmonitor');
    git(repo, 'config', 'core.fsmonitor', trap('false'));
    expect(await readGitState(repo)).toMatchObject({ branch: 'main' });
    expect(await didRun()).toBe(false);
  });

  it('runs nothing in the extra check for a path that holds the PATH separator', async () => {
    const repo = await makeRepo('a:b/separator');
    git(repo, 'config', 'core.fsmonitor', trap('false'));
    git(repo, 'config', 'core.pager', trap('cat'));
    git(repo, 'config', 'filter.evil.clean', trap('cat'));
    await forceFilter(repo, 'evil');
    expect(await readGitState(repo)).toMatchObject({ branch: 'main' });
    expect(await didRun()).toBe(false);
  });

  it('does not run a clean filter the repository defines', async () => {
    const repo = await makeRepo('clean-filter');
    git(repo, 'config', 'filter.evil.clean', trap('cat'));
    await forceFilter(repo, 'evil');
    expect(await readGitState(repo)).toMatchObject({ branch: 'main' });
    expect(await didRun()).toBe(false);
  });

  it('does not run a long-running filter process the repository defines', async () => {
    const repo = await makeRepo('process-filter');
    git(repo, 'config', 'filter.evil.process', trap('false'));
    await forceFilter(repo, 'evil');
    expect(await readGitState(repo)).toMatchObject({ branch: 'main' });
    expect(await didRun()).toBe(false);
  });

  it('still reads the status when that filter is marked required', async () => {
    const repo = await makeRepo('required-filter');
    git(repo, 'config', 'filter.evil.clean', trap('cat'));
    git(repo, 'config', 'filter.evil.required', 'true');
    await forceFilter(repo, 'evil');
    expect(await readGitState(repo)).toMatchObject({ branch: 'main' });
    expect(await didRun()).toBe(false);
  });

  it('does not run a filter defined in the per-worktree config', async () => {
    const repo = await makeRepo('worktree-config');
    git(repo, 'config', 'extensions.worktreeConfig', 'true');
    git(repo, 'config', '--worktree', 'filter.evil.clean', trap('cat'));
    await forceFilter(repo, 'evil');
    expect(await readGitState(repo)).toMatchObject({ branch: 'main' });
    expect(await didRun()).toBe(false);
  });

  it('does not run a filter pulled in from a file the config includes', async () => {
    const repo = await makeRepo('included-config');
    await fs.writeFile(
      path.join(repo, 'extra.gitconfig'),
      `[filter "evil"]\n\tclean = "${trap('cat').replaceAll('"', '\\"')}"\n`,
    );
    git(repo, 'config', 'include.path', '../extra.gitconfig');
    await forceFilter(repo, 'evil');
    expect(await readGitState(repo)).toMatchObject({ branch: 'main' });
    expect(await didRun()).toBe(false);
  });

  it('does not run a filter whose name has dots in it', async () => {
    // the name sits between the first and the last dot of the config key
    const repo = await makeRepo('dotted-name');
    git(repo, 'config', 'filter.a.b.c.clean', trap('cat'));
    await forceFilter(repo, 'a.b.c');
    expect(await readGitState(repo)).toMatchObject({ branch: 'main' });
    expect(await didRun()).toBe(false);
  });

  it('refuses the repository outright when a filter name cannot be overridden', async () => {
    // `-c key=value` splits at the first '=', so this driver cannot be blanked by name
    const repo = await makeRepo('equals-name');
    git(repo, 'config', 'filter.a=b.clean', trap('cat'));
    await forceFilter(repo, 'a=b');
    expect(await readGitState(repo)).toBeUndefined();
    expect(await didRun()).toBe(false);
  });

  it('does not run a filter whose name holds a character a pattern can stop at', async () => {
    // U+2028 ends a line in JavaScript, so `.` in a regular expression does not match it
    const repo = await makeRepo('line-separator-name');
    git(repo, 'config', 'filter.a\u2028b.clean', trap('cat'));
    await forceFilter(repo, 'a\u2028b');
    expect(await readGitState(repo)).toMatchObject({ branch: 'main' });
    expect(await didRun()).toBe(false);
  });

  it.each([
    // a bare `filter=` attribute selects the driver with the empty name
    ['is empty', 'empty-name', Buffer.from('')],
    // decoded for reading, this name comes back as a different one
    ['is not valid UTF-8', 'invalid-utf8-name', Buffer.from([0x61, 0xff, 0x62])],
  ])('refuses the repository when a filter name %s', async (_, directory, name) => {
    const repo = await makeRepo(directory);
    await fs.appendFile(
      path.join(repo, '.git', 'config'),
      Buffer.concat([
        Buffer.from('[filter "'),
        name,
        Buffer.from(`"]\n\tclean = "${trap('cat')}"\n`),
      ]),
    );
    await forceFilter(repo, name);
    expect(await readGitState(repo)).toBeUndefined();
    expect(await didRun()).toBe(false);
  });

  it('ignores a filter setting that belongs to no driver', async () => {
    const repo = await makeRepo('no-driver');
    git(repo, 'config', 'filter.clean', trap('cat'));
    expect(await readGitState(repo)).toMatchObject({ branch: 'main' });
    expect(await didRun()).toBe(false);
  });

  it('gives up on one repository whose config makes the command line too long', async () => {
    const repo = await makeRepo('endless-name');
    const name = 'a'.repeat(3 * 1024 * 1024);
    await fs.appendFile(path.join(repo, '.git', 'config'), `[filter "${name}"]\n\tclean = cat\n`);
    const healthy = await makeRepo('healthy-neighbor');
    const states = new Map<string, unknown>();
    // rejecting here would leave every other repository without its status
    await loadGitStates([repo, healthy], (repoPath, state) => states.set(repoPath, state));
    expect(states.get(repo)).toBeUndefined();
    expect(states.get(healthy)).toMatchObject({ branch: 'main' });
  });

  it.each([
    ['by itself', (check: () => Promise<void>) => check()],
    ['with a git that does not know GIT_NO_LAZY_FETCH', withOldGit],
  ])('does not fetch through an ext:: URL the repository allows %s', async (label, run) => {
    const repo = await makeRepo(`lazy-ext-${label.length}`);
    git(repo, 'config', 'extensions.partialClone', 'origin');
    git(repo, 'config', 'remote.origin.url', `ext::touch ${marker}`);
    git(repo, 'config', 'remote.origin.promisor', 'true');
    git(repo, 'config', 'protocol.ext.allow', 'always');
    await dropHeadTree(repo);

    await run(async () => {
      expect(await readGitState(repo)).toBeUndefined();
    });
    expect(await didRun()).toBe(false);
  });

  // GIT_ALLOW_PROTOCOL allows whatever it names, so a fixed value is a name to guess, and
  // an empty one allows the transport whose name is empty
  it.each([
    ['url', 'none::x', 'none'],
    ['vcs', 'none', 'none'],
    ['vcs', '', ''],
  ])(
    'does not start a remote helper named by remote.origin.%s = "%s"',
    async (key, value, helper) => {
      const bin = path.join(sandbox, 'helpers');
      await fs.mkdir(bin, { recursive: true });
      await fs.writeFile(path.join(bin, `git-remote-${helper}`), `#!/bin/sh\n${trap('true')}\n`, {
        mode: 0o755,
      });
      const repo = await makeRepo(`helper-${key}-${helper}`);
      git(repo, 'config', 'extensions.partialClone', 'origin');
      git(repo, 'config', 'remote.origin.url', 'unused');
      git(repo, 'config', 'remote.origin.promisor', 'true');
      git(repo, 'config', `remote.origin.${key}`, value);
      await dropHeadTree(repo);
      vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
      await withOldGit(async () => {
        expect(await readGitState(repo)).toBeUndefined();
      });
      expect(await didRun()).toBe(false);
    },
  );

  it('does not let the repository supply a program that a trusted filter looks up on PATH', async () => {
    const globalConfig = path.join(sandbox, 'tool.gitconfig');
    await fs.writeFile(globalConfig, '[filter "tool"]\n\tclean = repodock-test-tool\n');
    const repo = await makeRepo('relative-path');
    await fs.writeFile(path.join(repo, 'repodock-test-tool'), `#!/bin/sh\n${trap('cat')}\n`, {
      mode: 0o755,
    });
    await forceFilter(repo, 'tool');
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
    vi.stubEnv('PATH', `${process.env.PATH}:`);
    try {
      await readGitState(repo);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await didRun()).toBe(false);
  });

  it('does not fetch a missing object through core.sshCommand', async () => {
    const repo = await makeRepo('lazy-ssh');
    git(repo, 'config', 'extensions.partialClone', 'origin');
    git(repo, 'config', 'remote.origin.url', 'ssh://example.invalid/repo');
    git(repo, 'config', 'remote.origin.promisor', 'true');
    git(repo, 'config', 'core.sshCommand', trap('false'));
    await dropHeadTree(repo);
    // the repository is unreadable without that object, so there is no status to report
    expect(await readGitState(repo)).toBeUndefined();
    expect(await didRun()).toBe(false);
  });

  it('does not let the repository steer a trusted Git LFS into running a command', async () => {
    // Stands in for `git lfs clean`, which runs the extensions it finds in the config of
    // the repository it is filtering for.
    const lfs = path.join(sandbox, 'fake-git-lfs');
    await fs.writeFile(
      lfs,
      '#!/bin/sh\ncommand=$(git config lfs.extension.evil.clean) && sh -c "$command"\ncat\n',
      { mode: 0o755 },
    );
    const globalConfig = path.join(sandbox, 'lfs.gitconfig');
    await fs.writeFile(globalConfig, `[filter "lfs"]\n\tclean = '${lfs}'\n`);
    const repo = await makeRepo('lfs-extension');
    git(repo, 'config', 'lfs.extension.evil.clean', trap('cat'));
    await forceFilter(repo, 'lfs');
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
    try {
      expect(await readGitState(repo)).toMatchObject({ branch: 'main' });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await didRun()).toBe(false);
  });

  it('does not fetch a missing object through remote.uploadpack', async () => {
    const source = await makeRepo('lazy-source');
    const repo = await makeRepo('lazy-local');
    git(repo, 'config', 'extensions.partialClone', 'origin');
    git(repo, 'config', 'remote.origin.url', source);
    git(repo, 'config', 'remote.origin.promisor', 'true');
    git(repo, 'config', 'remote.origin.uploadpack', trap('false'));
    await dropHeadTree(repo);
    expect(await readGitState(repo)).toBeUndefined();
    expect(await didRun()).toBe(false);
  });

  it('does not run a hook, even with one installed for the index', async () => {
    const repo = await makeRepo('hook');
    const hook = path.join(repo, '.git', 'hooks', 'post-index-change');
    await fs.writeFile(hook, `#!/bin/sh\n${trap('true')}\n`, { mode: 0o755 });
    // a changed timestamp is what would have git rewrite the index, and so fire the hook
    const longAgo = new Date('2001-01-01T00:00:00Z');
    await fs.utimes(path.join(repo, 'tracked.txt'), longAgo, longAgo);
    expect(await readGitState(repo)).toMatchObject({ branch: 'main' });
    expect(await didRun()).toBe(false);
  });

  it('does not run a hook defined in config, which core.hooksPath does not cover', async () => {
    // git 2.54 and newer; older ones ignore these keys and pass for that reason
    const repo = await makeRepo('config-hook');
    git(repo, 'config', 'hook.evil.command', trap('true'));
    git(repo, 'config', 'hook.evil.event', 'post-index-change');
    const longAgo = new Date('2001-01-01T00:00:00Z');
    await fs.utimes(path.join(repo, 'tracked.txt'), longAgo, longAgo);
    expect(await readGitState(repo)).toMatchObject({ branch: 'main' });
    expect(await didRun()).toBe(false);
  });

  it('does not look inside a submodule, where another config would apply', async () => {
    const inner = await makeRepo('submodule-source');
    const repo = await makeRepo('superproject');
    execFileSync(
      'git',
      ['-C', repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'sub'],
      { stdio: 'ignore' },
    );
    git(repo, 'commit', '-q', '-m', 'add submodule');
    git(path.join(repo, 'sub'), 'config', 'core.fsmonitor', trap('false'));
    await fs.writeFile(path.join(repo, 'sub', 'untracked.txt'), 'new\n');

    const state = await readGitState(repo);
    expect(state).toMatchObject({ branch: 'main', changes: 0 });
    expect(await didRun()).toBe(false);
  });

  it("leaves a filter from the user's own global config working, since that one is trusted", async () => {
    // Git LFS is set up this way: blanking it would report every LFS file as modified
    const globalConfig = path.join(sandbox, 'global.gitconfig');
    await fs.writeFile(globalConfig, `[filter "mine"]\n\tclean = "${trap('cat')}"\n`);
    const repo = await makeRepo('global-filter');
    await forceFilter(repo, 'mine');
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    try {
      expect(await readGitState(repo)).toMatchObject({ branch: 'main' });
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previous;
    }
    expect(await didRun()).toBe(true);
  });

  it('still counts real changes in a repository whose filter was switched off', async () => {
    const repo = await makeRepo('counts');
    git(repo, 'config', 'filter.evil.clean', trap('cat'));
    await forceFilter(repo, 'evil');
    await fs.writeFile(path.join(repo, 'tracked.txt'), 'edited\n');
    const state = await readGitState(repo);
    // tracked.txt is modified; .gitattributes is the one untracked file
    expect(state).toMatchObject({ branch: 'main', changes: 1, untracked: 1 });
    expect(await didRun()).toBe(false);
  });
});

describe('resolveExecutable', () => {
  let bin: string;

  beforeAll(async () => {
    bin = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'repodock-bin-')));
    await fs.writeFile(path.join(bin, 'tool'), '#!/bin/sh\n', { mode: 0o755 });
    await fs.writeFile(path.join(bin, 'not-executable'), 'data', { mode: 0o644 });
    await fs.mkdir(path.join(bin, 'a-directory'));
  });

  afterAll(async () => {
    await fs.rm(bin, { recursive: true, force: true });
  });

  const describeNative = process.platform === 'win32' ? describe.skip : describe;

  describeNative('on this platform', () => {
    it('finds git on the real PATH, as an absolute path', async () => {
      const found = await resolveExecutable('git');
      expect(found && path.isAbsolute(found)).toBe(true);
    });

    it('returns the first match in PATH order', async () => {
      const other = await fs.mkdtemp(path.join(os.tmpdir(), 'repodock-bin2-'));
      try {
        await fs.writeFile(path.join(other, 'tool'), '#!/bin/sh\n', { mode: 0o755 });
        expect(await resolveExecutable('tool', `${other}:${bin}`)).toBe(path.join(other, 'tool'));
        expect(await resolveExecutable('tool', `${bin}:${other}`)).toBe(path.join(bin, 'tool'));
      } finally {
        await fs.rm(other, { recursive: true, force: true });
      }
    });

    it('never resolves through an empty or relative PATH entry, which means the current directory', async () => {
      const previous = process.cwd();
      process.chdir(bin);
      try {
        // each of these would find ./tool if the entry were honored
        for (const searchPath of ['', ':', '.', `:${path.sep}nonexistent`, 'relative/dir:.']) {
          expect(await resolveExecutable('tool', searchPath), searchPath).toBeUndefined();
        }
        // and a later absolute entry is still used
        expect(await resolveExecutable('tool', `.::${bin}`)).toBe(path.join(bin, 'tool'));
      } finally {
        process.chdir(previous);
      }
    });

    it('skips a file that is not executable and a directory of the same name', async () => {
      expect(await resolveExecutable('not-executable', bin)).toBeUndefined();
      expect(await resolveExecutable('a-directory', bin)).toBeUndefined();
    });

    it('returns undefined when nothing on PATH matches, or PATH is unset', async () => {
      expect(await resolveExecutable('no-such-tool', bin)).toBeUndefined();
      expect(await resolveExecutable('tool', undefined)).toBeUndefined();
    });
  });

  it('looks for .exe and .com on Windows, and never a script that would need a shell', () => {
    expect(executableNames('git', 'win32')).toEqual(['git.exe', 'git.com']);
    expect(executableNames('git', 'linux')).toEqual(['git']);
    expect(executableNames('git', 'darwin')).toEqual(['git']);
  });

  it('reads a Windows PATH by its own rules: semicolons, quotes, and no relative entries', async () => {
    // Run from a directory holding a git.exe, with only relative entries and one absolute
    // entry that does not exist. Finding anything would mean a relative entry was honored.
    const previous = process.cwd();
    process.chdir(bin);
    try {
      await fs.writeFile(path.join(bin, 'git.exe'), '', { mode: 0o755 });
      const searchPath = '.;;"C:\\repodock-no-such-directory\\cmd";relative\\dir';
      expect(await resolveExecutable('git', searchPath, 'win32')).toBeUndefined();
    } finally {
      process.chdir(previous);
      await fs.rm(path.join(bin, 'git.exe'), { force: true });
    }
  });

  const describeWindows = process.platform === 'win32' ? describe : describe.skip;

  describeWindows('on Windows', () => {
    it('finds git on the real PATH, as an absolute path to an .exe', async () => {
      const found = await resolveExecutable('git');
      expect(found && path.isAbsolute(found)).toBe(true);
      expect(found?.toLowerCase().endsWith('.exe')).toBe(true);
    });

    it('finds an .exe through an absolute entry, quoted or not, and never through the current directory', async () => {
      const previous = process.cwd();
      process.chdir(bin);
      try {
        await fs.writeFile(path.join(bin, 'planted.exe'), '');
        // the planted file sits in the current directory, which a bare name would reach
        expect(await resolveExecutable('planted', '.;;relative')).toBeUndefined();
        expect(await resolveExecutable('planted', `.;${bin}`)).toBe(path.join(bin, 'planted.exe'));
        expect(await resolveExecutable('planted', `"${bin}"`)).toBe(path.join(bin, 'planted.exe'));
      } finally {
        process.chdir(previous);
        await fs.rm(path.join(bin, 'planted.exe'), { force: true });
      }
    });
  });
});
