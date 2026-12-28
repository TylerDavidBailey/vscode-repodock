import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// a dead network mount: the call neither succeeds nor fails
vi.mock('node:fs/promises', () => ({ stat: () => new Promise(() => undefined) }));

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
