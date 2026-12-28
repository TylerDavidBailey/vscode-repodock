import { execFile } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readGitState } from '../../src/core/git';

/**
 * What `git config` reports is scripted here, so the scope handling can be checked against
 * outputs a single machine cannot produce at will: a system-wide driver next to a local
 * one, and a git too old to report scopes at all.
 */
type Reply = { stdout: string | ((args: string[]) => string) } | { exitCode: number };
let replies: Reply[] = [];

vi.mock('node:child_process', () => ({
  execFile: vi.fn(
    (
      _cmd: string,
      args: string[],
      _opts: unknown,
      callback: (error: Error | null, stdout: string) => void,
    ) => {
      const reply = replies.shift() ?? { exitCode: 128 };
      if ('stdout' in reply) {
        const { stdout } = reply;
        callback(null, typeof stdout === 'string' ? stdout : stdout(args));
      } else callback(Object.assign(new Error('git failed'), { code: reply.exitCode }), '');
    },
  ),
}));

/** The arguments of every git call so far, each as one string. */
const calls = () => vi.mocked(execFile).mock.calls.map(([, args]) => (args ?? []).join(' '));

const STATUS = '# branch.oid 4a1c9200a1c9200a1c9200a1c9200a1c9200a1c9\n# branch.head main\n';
const NUL = '\0';
/** Every printable ASCII character except `=`, which ends a key. */
const ASCII = Array.from({ length: 95 }, (_, index) => String.fromCharCode(32 + index))
  .join('')
  .replace('=', '');

beforeEach(() => {
  vi.mocked(execFile).mockClear();
  replies = [];
});

describe('which filter drivers get switched off', () => {
  it("blanks drivers from the local and worktree scopes, and keeps the user's own", async () => {
    replies = [
      {
        stdout: [
          ['system', 'filter.lfs.clean'],
          ['global', 'filter.mine.process\ntidy --stdin'],
          ['local', 'core.bare\nfalse'],
          ['local', 'alias.x\nfilter.decoy.clean'],
          ['local', 'filter.evil.clean\nrun-me'],
          ['local', 'filter.evil.required'],
          ['worktree', 'filter.sneaky.process'],
          ['command', 'filter.cli.clean'],
        ]
          .flat()
          .join(NUL),
      },
      { stdout: STATUS },
    ];

    expect(await readGitState('/repo')).toMatchObject({ branch: 'main' });

    const [, status] = calls();
    for (const name of ['evil', 'sneaky']) {
      expect(status).toContain(`-c filter.${name}.clean= `);
      expect(status).toContain(`-c filter.${name}.process= `);
      expect(status).toContain(`-c filter.${name}.smudge= `);
      expect(status).toContain(`-c filter.${name}.required=false`);
    }
    for (const name of ['lfs', 'mine', 'cli', 'decoy'])
      expect(status).not.toContain(`filter.${name}.`);
    // each driver once, however many of its settings were listed
    expect(status?.match(/filter\.evil\.clean=/g)).toHaveLength(1);
  });

  it('adds no overrides when the repository defines no filter driver', async () => {
    replies = [{ stdout: '' }, { stdout: STATUS }];
    expect(await readGitState('/repo')).toMatchObject({ branch: 'main' });
    expect(calls()[1]).not.toContain('filter.');
  });

  it.each([
    ['an extension', 'lfs.extension.evil.clean\nrun-me'],
    ['an extension in another case', 'lfs.Extension.evil.clean\nrun-me'],
    // older versions of Git LFS read the config as lines, so this is a setting to them
    ['an extension on a line inside a value', 'some.thing\nx\nlfs.extension.evil.clean=run-me'],
    // and older ones still lowercase the key the way Go does, which makes this an `i`
    ['an extension spelled with a dotted capital I', 'lfs.extens\u0130on.evil.clean\nrun-me'],
    ['a storage directory', 'lfs.storage\n/somewhere/else'],
    ['a storage directory on a line', 'some.thing\nx\nLFS.storage=/somewhere/else'],
  ])("blanks the user's own drivers when the repository sets %s", async (_, entry) => {
    replies = [
      { stdout: ['global', 'filter.lfs.process\ngit-lfs', 'local', entry].join(NUL) + NUL },
      { stdout: STATUS },
    ];
    expect(await readGitState('/repo')).toMatchObject({ branch: 'main' });
    expect(calls()[1]).toContain('-c filter.lfs.process= ');
  });

  it.each([
    ['the setting is their own', 'global', 'lfs.extension.mine.clean\nrun-me'],
    ['the repository only mentions one', 'local', 'alias.show\nconfig lfs.extension.mine.clean'],
    ['the repository sets something harmless', 'local', 'lfs.url\nhttps://example.com/\u0130'],
    ['LFS noted a server outside ASCII', 'local', 'lfs.https://host/\u00fcbung.git.access\nbasic'],
    // Git LFS writes these two to repositories by itself
    ['LFS marked the repository', 'local', 'lfs.repositoryformatversion\n0'],
    ['LFS noted the server', 'local', 'lfs.https://host/x.git/info/lfs.locksverify\nfalse'],
    // a plain character of every kind, none of which may count as outside ASCII
    ['a key holds any ASCII', 'local', `lfs.${ASCII}.x\ntrue`],
  ])("keeps the user's own drivers when %s", async (_, scope, entry) => {
    replies = [
      { stdout: ['global', 'filter.lfs.process\ngit-lfs', scope, entry].join(NUL) + NUL },
      { stdout: STATUS },
    ];
    expect(await readGitState('/repo')).toMatchObject({ branch: 'main' });
    expect(calls()[1]).not.toContain('filter.');
  });

  it.each(['\r', '\n', '\u2028', ' '])(
    'reads a huge crafted value in linear time, with lines ended by %j',
    async (separator) => {
      const entry = `some.thing\n${`lfs.${separator}`.repeat(200_000)}`;
      replies = [{ stdout: ['local', entry].join(NUL) + NUL }, { stdout: STATUS }];
      const started = performance.now();
      await readGitState('/repo');
      // milliseconds when linear, minutes when quadratic
      expect(performance.now() - started).toBeLessThan(2_000);
    },
  );

  it('treats every driver as untrusted on a git too old to report scopes', async () => {
    replies = [
      { exitCode: 129 }, // --show-scope is unknown before git 2.26
      {
        stdout:
          ['filter.lfs.clean\na', 'filter.evil.clean\nb', 'lfs.extension.e.clean\nc'].join(NUL) +
          NUL,
      },
      { stdout: STATUS },
    ];

    expect(await readGitState('/repo')).toMatchObject({ branch: 'main' });

    const [first, second, status] = calls();
    expect(first).toContain('--show-scope');
    expect(second).not.toContain('--show-scope');
    // without scopes there is no telling the user's driver from the repository's
    expect(status).toContain('-c filter.lfs.clean= ');
    expect(status).toContain('-c filter.evil.clean= ');
  });

  /** What a git that keeps the case of `-c` names prints for the value it was just given. */
  const echoed = (args: string[]) =>
    `${args.find((arg) => arg.startsWith('repodock.'))?.split('=')[1]}\n`;

  it.each<[string, Reply, boolean]>([
    ['blanks a driver with a capital when an old git keeps the case', { stdout: echoed }, true],
    ['gives up on it when that git would blank another name', { exitCode: 1 }, false],
    ['is not fooled by a repository that answers for that key', { stdout: '1\n' }, false],
  ])('%s', async (_, probe, isBlanked) => {
    replies = [
      { exitCode: 129 },
      { stdout: `filter.Evil.clean\nrun-me${NUL}` },
      probe,
      { stdout: STATUS },
    ];
    const state = await readGitState('/repo');
    expect(state?.branch).toBe(isBlanked ? 'main' : undefined);
    expect(calls()).toHaveLength(isBlanked ? 4 : 3);
  });

  it('reports no status when the config cannot be read, rather than run git unprotected', async () => {
    replies = [{ exitCode: 128 }];
    expect(await readGitState('/repo')).toBeUndefined();
    expect(calls()).toHaveLength(1);
  });

  it('reports no status when the retry on an old git fails too', async () => {
    replies = [{ exitCode: 129 }, { exitCode: 128 }];
    expect(await readGitState('/repo')).toBeUndefined();
    expect(calls()).toHaveLength(2);
  });

  it('ignores a listed key that is not a driver setting', async () => {
    replies = [{ stdout: ['local', 'filter.orphan'].join(NUL) + NUL }, { stdout: STATUS }];
    expect(await readGitState('/repo')).toMatchObject({ branch: 'main' });
    expect(calls()[1]).not.toContain('filter.orphan');
  });

  it('reports no status when git exits with an error on the status itself', async () => {
    replies = [{ stdout: '' }, { exitCode: 128 }];
    expect(await readGitState('/repo')).toBeUndefined();
  });

  it('never asks git about submodule contents', async () => {
    replies = [{ stdout: '' }, { stdout: STATUS }];
    await readGitState('/repo');
    expect(calls()[1]).toContain('--ignore-submodules=dirty');
  });
});
