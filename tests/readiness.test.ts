import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReadinessCheck } from '../src/platform/observability/readiness.js';

describe('database readiness probe', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  it('caches success, shares concurrent checks, and recovers after a failure', async () => {
    vi.useFakeTimers();
    const probe = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('private database error'))
      .mockResolvedValue(true);
    const check = createReadinessCheck(probe, { cacheMs: 100, timeoutMs: 20 });
    expect(await Promise.all([check(), check()])).toEqual([true, true]);
    expect(probe).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(101);
    expect(await check()).toBe(false);
    expect(await check()).toBe(false);
    await vi.advanceTimersByTimeAsync(101);
    expect(await check()).toBe(true);
    expect(probe).toHaveBeenCalledTimes(3);
  });
  it('bounds hung queries without accumulating more SQL requests', async () => {
    vi.useFakeTimers();
    let finish!: (value: boolean) => void;
    const probe = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    const check = createReadinessCheck(probe, { timeoutMs: 20, cacheMs: 100 });
    const first = check();
    await vi.advanceTimersByTimeAsync(21);
    expect(await first).toBe(false);
    await vi.advanceTimersByTimeAsync(101);
    expect(await check()).toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);
    finish(true);
    await vi.advanceTimersByTimeAsync(1);
    const next = check();
    await vi.advanceTimersByTimeAsync(21);
    expect(await next).toBe(false);
    expect(probe).toHaveBeenCalledTimes(2);
    finish(true);
  });
});
