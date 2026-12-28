import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// a dead network mount: the call neither succeeds nor fails
vi.mock('node:fs/promises', () => ({ stat: vi.fn(() => new Promise(() => undefined)) }));

import * as fs from 'node:fs/promises';
import { isMissingDirectory } from '../../src/core/paths';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

it('does not call a folder missing, or wait for good, when the disk never answers', async () => {
  const answer = isMissingDirectory('/mnt/dead/repo');
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await answer).toBe(false);
});

it('asks a disk that never answers only once per folder, since each call holds a thread', async () => {
  vi.mocked(fs.stat).mockClear();
  const answers = Promise.all([1, 2, 3].map(() => isMissingDirectory('/mnt/dead/other')));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await answers).toEqual([false, false, false]);
  const later = isMissingDirectory('/mnt/dead/other');
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await later).toBe(false);
  expect(fs.stat).toHaveBeenCalledTimes(1);
});
