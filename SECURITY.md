# Security Policy

## Supported versions

Only the latest release gets security fixes. Each release ships at the same version to
both the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=tylerdavidbailey.repodock)
and [Open VSX](https://open-vsx.org/extension/tylerdavidbailey/repodock), so upgrading on
either registry gets you the fix.

## Report a vulnerability

Do not open a public issue for a security problem. Use GitHub's private vulnerability
reporting instead: open the repository's **Security** tab, then choose
**Report a vulnerability**. You get a response within a few days.

## Design notes for reviewers

- RepoDock makes no network requests and collects no telemetry. It stores only folder
  paths, last-opened timestamps, pins, and which rows are folded, in VS Code's local
  storage.
- The published bundle has no runtime npm dependencies.
- The only external program it runs is git, through `execFile` with no shell: a
  `git config` read, then `git status --porcelain=v2 --branch`, in each repository under
  the folders the user configured. For a path that holds the `PATH` separator, a
  `git rev-parse --resolve-git-dir` comes first.
- It runs git in repositories the user has not opened, so it treats each repository's own
  config as untrusted. A repository unpacked from an archive carries whatever `.git/config`
  its author wrote, and git runs programs named there during an ordinary `git status`.
  Every git call therefore:
  - turns off `core.fsmonitor`, points `core.hooksPath` at nothing, and turns off
    `core.virtualFilesystem`, `core.useGvfsHelper`, and the command hooks of Microsoft's
    fork of git;
  - sets `GIT_ALLOW_PROTOCOL` to a random name, so a repository declared as a partial clone
    cannot make git fetch through `core.sshCommand`, `remote.<name>.uploadpack`, an `ext::`
    URL, or a remote helper. The variable outranks every `protocol.*` setting in the
    repository's config, and the name is random because a repository can name any transport
    it can guess;
  - blanks every filter driver (`filter.<name>.clean` and `.process`) that the repository
    or its worktree config defines, leaving drivers from the user's own global and system
    config in place. A repository whose driver cannot be blanked by name (the name is empty,
    holds a `=`, or is not valid UTF-8) gets no status. In a repository that sets a Git LFS
    extension (`lfs.extension.*`) or storage directory (`lfs.storage`), the user's own
    drivers are blanked too, because the user's Git LFS would run the one and write to the
    other;
  - passes `--ignore-submodules=dirty`, so git does not run inside a submodule under that
    submodule's config;
  - runs with `GIT_OPTIONAL_LOCKS=0`, so the index is never rewritten. That is also what
    keeps a hook defined in config (git 2.54 and newer) from firing;
  - drops inherited variables such as `GIT_DIR` that point git at another repository, and
    sets `GIT_CEILING_DIRECTORIES`, so a folder with a broken `.git` is not answered for by
    the repository around it (on Windows, except where a configured folder is itself a link).
- Git is started by an absolute path found on `PATH`, never by the bare name `git`, and
  `PATH` entries that are empty or relative are skipped. A `git.exe` placed in a project
  folder therefore cannot be picked up in place of the real one. Git gets a `PATH` without
  those entries too, so a repository cannot supply a program that git or a filter looks up.
- Repository names, paths, and branch names are shown as plain text. In tooltips they are
  appended as text rather than markdown, with bare web addresses broken up, and tooltips
  are not trusted markdown, so a crafted name cannot produce a link or run a command. Notifications do render links, so
  every message that holds a name goes through `withoutLinks` (`src/core/messages.ts`).
- In Restricted Mode, which VS Code applies to an untrusted workspace, it ignores
  `repodock.directories`, `repodock.exclude`, and `repodock.maxDepth` when those settings
  come from workspace configuration. A checked-out repository therefore cannot redirect or
  deepen scanning.
- Symlinked directories are not followed while scanning.

What is out of scope: a repository's working tree is still read by git, so RepoDock
inherits git's own handling of a malformed index or object. Keep git up to date.

Git LFS that the user set up globally does run in other repositories, as it does for any
`git status`, and keeps a copy of each file it filters under the repository's `.git/lfs`. A
repository that makes that folder a symlink sends those copies, named by their hash,
elsewhere.
