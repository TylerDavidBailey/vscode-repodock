import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadGitStates } from '../../src/core/git';
import type { GitState } from '../../src/core/types';

// simulate git outcomes per repo path: a timeout kill vs. an ordinary failure
vi.mock('node:child_process', () => ({
  execFile: vi.fn(
    (
      _cmd: string,
      args: string[],
      _opts: unknown,
      callback: (error: Error | null, stdout: string) => void,
    ) => {
      // the repository follows -C, after the options every call starts with
      const repoPath = args[args.indexOf('-C') + 1];
      if (repoPath?.endsWith('/slow-repo')) {
        callback(Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' }), '');
      } else {
        callback(Object.assign(new Error('not a repository'), { code: 128 }), '');
      }
    },
  ),
}));

describe('loadGitStates on git failures', () => {
  it('marks a timeout kill as transient, but not an ordinary git failure', async () => {
    const results = new Map<string, { state: GitState | undefined; timedOut: boolean }>();
    const { gitMissing } = await loadGitStates(
      ['/slow-repo', '/broken-repo'],
      (repoPath, state, timedOut) => {
        results.set(repoPath, { state, timedOut });
      },
    );
    expect(gitMissing).toBe(false);
    expect(results.get('/slow-repo')).toEqual({ state: undefined, timedOut: true });
    expect(results.get('/broken-repo')).toEqual({ state: undefined, timedOut: false });
  });

  it('marks it for a path that takes the extra check, whose timeout is as transient', async () => {
    const seen: boolean[] = [];
    await loadGitStates([`/a${path.delimiter}b/slow-repo`], (_path, _state, timedOut) => {
      seen.push(timedOut);
    });
    expect(seen).toEqual([true]);
  });

  it('runs git without optional locks, so a background status never blocks the user', async () => {
    await loadGitStates(['/broken-repo'], () => {});
    const options = vi.mocked(execFile).mock.calls.at(-1)?.[2] as { env?: NodeJS.ProcessEnv };
    expect(options.env?.GIT_OPTIONAL_LOCKS).toBe('0');
    // the rest of the environment still reaches git: its own helpers are found on PATH
    expect(options.env?.PATH).toBe(process.env.PATH);
  });

  it('starts git by absolute path, never by a bare name the current directory could answer', async () => {
    await loadGitStates(['/broken-repo'], () => {});
    for (const [command] of vi.mocked(execFile).mock.calls) {
      expect(path.isAbsolute(command), command).toBe(true);
    }
  });

  it('hardens every call, with the options ahead of the subcommand', async () => {
    vi.mocked(execFile).mockClear();
    await loadGitStates(['/broken-repo'], () => {});
    const calls = vi.mocked(execFile).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    for (const [, args, settings] of calls) {
      const options = (args ?? []).slice(0, (args ?? []).indexOf('-C')).join(' ');
      expect(options).toContain('--no-pager');
      expect(options).toContain('-c core.fsmonitor=');
      expect(options).toContain('-c core.hooksPath=/dev/null');
      expect(options).toContain('-c core.virtualFilesystem=');
      expect(options).toContain('-c core.useGvfsHelper=false');
      // the variable, not `-c protocol.allow=never`, which a repository can override
      const { env } = settings as { env?: NodeJS.ProcessEnv };
      expect(env?.COMMAND_HOOK_LOCK).toBe('true');
      // random, because a repository can name any transport it can guess
      expect(env?.GIT_ALLOW_PROTOCOL).toMatch(/^none-[0-9a-f-]{36}$/);
    }
  });

  it('reads the config before the status, and gives up on the repository when that fails', async () => {
    vi.mocked(execFile).mockClear();
    await loadGitStates(['/broken-repo'], () => {});
    const subcommands = vi
      .mocked(execFile)
      .mock.calls.map(([, args]) => (args ?? [])[(args ?? []).indexOf('-C') + 2]);
    // the config read failed, so no status was attempted with unknown filters live
    expect(subcommands).toEqual(['config']);
  });
});
