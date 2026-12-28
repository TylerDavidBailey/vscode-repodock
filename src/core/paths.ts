import * as fs from 'node:fs/promises';

/**
 * Key for comparing filesystem paths for equality. Linux is the only platform whose
 * filesystem is case-sensitive by default, so keys fold case everywhere else: NTFS is
 * case-insensitive and VS Code is inconsistent about drive-letter casing (`c:\...` vs
 * `C:\...`), and macOS ships case-insensitive APFS. Without folding on macOS, two scan
 * roots differing only in case are the same directory but different keys, and every
 * repo under them is listed twice.
 *
 * A case-sensitive APFS volume is the known exception and is not detected: two repos
 * there whose paths differ only in case collapse to one entry.
 */
export function canonicalPathKey(p: string): string {
  return process.platform === 'linux' ? p : p.toLowerCase();
}

/** Long for a local disk, and short enough that a command run on a row still feels answered. */
const STAT_TIMEOUT_MS = 2_000;

/**
 * The checks still waiting for an answer, by path. Each one holds one of Node's few file
 * system threads, for good on a dead network mount, so asking again must not start another.
 */
const pendingChecks = new Map<string, Promise<boolean>>();

function checkMissing(p: string): Promise<boolean> {
  const pending = pendingChecks.get(p);
  if (pending) return pending;
  const check = fs
    .stat(p)
    .then(
      (stats) => !stats.isDirectory(),
      (error: unknown) => {
        const { code } = error as NodeJS.ErrnoException;
        return code === 'ENOENT' || code === 'ENOTDIR';
      },
    )
    .finally(() => pendingChecks.delete(p));
  pendingChecks.set(p, check);
  return check;
}

/**
 * Whether `p` is known to no longer be a directory: nothing is there, or a file took its
 * place. Any other outcome (permissions, a stale network handle, a dead network mount that
 * never answers) is false, because "could not check" is not "gone".
 */
export async function isMissingDirectory(p: string): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, STAT_TIMEOUT_MS);
  });
  try {
    return await Promise.race([checkMissing(p), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
