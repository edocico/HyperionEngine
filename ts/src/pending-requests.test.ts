import { describe, it, expect } from 'vitest';
import { PendingRequests } from './pending-requests';

describe('PendingRequests (P5)', () => {
  it('settles queries and state-hashes by id and ignores unknown or duplicate replies', () => {
    const pending = new PendingRequests();

    const q1 = pending.addQuery();
    const q2 = pending.addQuery();
    const h1 = pending.addStateHash();

    expect(pending.pendingCount).toBe(3);
    expect(pending.settleQuery(999, { ok: true, type: 'raycast', hit: null })).toBe(false);

    expect(pending.settleQuery(q1.id, { ok: true, type: 'raycast', hit: null })).toBe(true);
    // Duplicate reply is ignored
    expect(pending.settleQuery(q1.id, { ok: false, error: 'late' })).toBe(false);

    expect(pending.settleStateHash(h1.id, 123n)).toBe(true);
    expect(pending.settleStateHash(h1.id, 456n)).toBe(false);

    expect(pending.settleQuery(q2.id, { ok: true, type: 'aabb', entities: [1, 2] })).toBe(true);
    expect(pending.pendingCount).toBe(0);

    return Promise.all([
      expect(q1.promise).resolves.toEqual({ ok: true, type: 'raycast', hit: null }),
      expect(q2.promise).resolves.toEqual({ ok: true, type: 'aabb', entities: [1, 2] }),
      expect(h1.promise).resolves.toBe(123n),
    ]);
  });

  it('destroy() rejects pending and later queries with AbortError, and resolves pending and later state-hashes with null', async () => {
    const pending = new PendingRequests();
    const q = pending.addQuery();
    const h = pending.addStateHash();

    pending.destroy();
    expect(pending.isClosed).toBe(true);
    expect(pending.pendingCount).toBe(0);

    // Late replies after destroy are ignored without error.
    expect(pending.settleQuery(q.id, { ok: true, type: 'raycast', hit: null })).toBe(false);
    expect(pending.settleStateHash(h.id, 99n)).toBe(false);

    await expect(q.promise).rejects.toSatisfy(
      (err: unknown) => err instanceof DOMException && err.name === 'AbortError',
    );
    await expect(h.promise).resolves.toBeNull();

    // Later requests submitted after destroy follow the same per-kind policy.
    await expect(pending.addQuery().promise).rejects.toSatisfy(
      (err: unknown) => err instanceof DOMException && err.name === 'AbortError',
    );
    await expect(pending.addStateHash().promise).resolves.toBeNull();
  });

  it('fail() after ready rejects queries with an Error naming the failure (first failure wins) and resolves state-hashes with null', async () => {
    const pending = new PendingRequests();
    const q = pending.addQuery();
    const h = pending.addStateHash();

    pending.fail('Engine Worker crashed: oom');
    pending.fail('Second unrelated error');

    await expect(q.promise).rejects.toThrow('Engine Worker crashed: oom');
    await expect(h.promise).resolves.toBeNull();

    await expect(pending.addQuery().promise).rejects.toThrow('Engine Worker crashed: oom');
    await expect(pending.addStateHash().promise).resolves.toBeNull();
  });
});
