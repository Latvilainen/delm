import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, rm as rmEntry, utimes, stat, readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ClaimStore, DEFAULT_STALE_MS, CLAIM_STATUS } from './claims.js';

const dirs = [];

async function tempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'delm-claims-test-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function makeStore(dir, overrides = {}) {
  return new ClaimStore({ dir, runId: 'run-1', ...overrides });
}

describe('DELM-CORE-CARVE-V1 — claims: atomic mkdir lock + heartbeat', () => {
  it('defaults the stale threshold to 900_000 ms (900 s)', () => {
    expect(DEFAULT_STALE_MS).toBe(900_000);
    expect(CLAIM_STATUS).toEqual({ CLAIMED: 'claimed', CONTESTED: 'contested', LOST_RACE: 'lost-race' });
    const store = makeStore('/tmp/unused-claims-dir');
    expect(store.staleMs).toBe(900_000);
  });

  it('claims with mkdir, writes the hb file, and releases with rm -rf', async () => {
    const dir = await tempDir();
    const store = makeStore(dir);
    const res = await store.claim('w0g0', 'worker:w0g0');
    expect(res.status).toBe('claimed');
    expect(res.taskId).toBe('w0g0');
    expect(res.agent).toBe('worker:w0g0');
    expect(res.lockDir).toBe(path.join(dir, 'run-1', 'w0g0.lock'));
    expect((await stat(res.lockDir)).isDirectory()).toBe(true);

    const hbPath = path.join(res.lockDir, 'hb');
    const hb = (await readFile(hbPath, 'utf8')).trim();
    expect(hb).toMatch(/^worker:w0g0 \d+$/);
    expect(store.readOwner('w0g0').label).toBe('worker:w0g0');

    const released = await store.release('w0g0');
    expect(released.released).toBe(true);
    await expect(stat(res.lockDir)).rejects.toMatchObject({ code: 'ENOENT' });

    // Releasing an absent lock is benign and reports released=false.
    const again = await store.release('w0g0');
    expect(again.released).toBe(false);

    // A released task is claimable again.
    const reclaimed = await store.claim('w0g0', 'worker:next');
    expect(reclaimed.status).toBe('claimed');
    expect(store.readOwner('w0g0').label).toBe('worker:next');
  });

  it('two concurrent claims yield exactly one winner', async () => {
    const dir = await tempDir();
    const a = makeStore(dir);
    const b = makeStore(dir);
    const results = await Promise.all([
      a.claim('t1', 'worker:a'),
      b.claim('t1', 'worker:b'),
    ]);
    const winners = results.filter((r) => r.status === 'claimed');
    const losers = results.filter((r) => r.status !== 'claimed');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(['contested', 'lost-race']).toContain(losers[0].status);

    const owner = a.readOwner('t1');
    expect(owner.label).toBe(winners[0].agent);
    const runFiles = await readdir(path.join(dir, 'run-1'));
    expect(runFiles.filter((f) => f === 't1.lock')).toHaveLength(1);
    expect(runFiles.some((f) => f.startsWith('t1.taken-'))).toBe(false);
  });

  it('a fresh lock is contested (never stolen) and names the owner', async () => {
    const dir = await tempDir();
    const a = makeStore(dir);
    const b = makeStore(dir);
    const first = await a.claim('t1', 'worker:a');
    expect(first.status).toBe('claimed');

    const second = await b.claim('t1', 'worker:b');
    expect(second.status).toBe('contested');
    expect(second.owner.label).toBe('worker:a');
    expect(second.stale).toBe(false);
    expect(a.readOwner('t1').label).toBe('worker:a');

    // Explicit takeover refuses a fresh lock too.
    const steal = await b.takeover('t1', 'worker:b');
    expect(steal.status).toBe('contested');
    expect(a.readOwner('t1').label).toBe('worker:a');
  });

  it('heartbeat re-arms the hb mtime without changing its content', async () => {
    const dir = await tempDir();
    let clock = 1_700_000_000_000;
    const store = makeStore(dir, { now: () => clock, staleMs: 60_000 });
    await store.claim('t1', 'worker:a');
    const hbPath = store.heartbeatPath('t1');
    const before = await stat(hbPath);
    expect(Math.round(before.mtimeMs)).toBe(clock);
    const contentBefore = await readFile(hbPath, 'utf8');

    clock += 10_000;
    const beat = await store.heartbeat('t1');
    expect(beat.ok).toBe(true);
    expect(beat.heartbeatAt).toBe(clock);
    const after = await stat(hbPath);
    expect(Math.round(after.mtimeMs)).toBe(clock);
    expect(Math.round(after.mtimeMs)).toBeGreaterThan(Math.round(before.mtimeMs));
    expect(await readFile(hbPath, 'utf8')).toBe(contentBefore);

    const check = await store.staleCheck('t1');
    expect(check.exists).toBe(true);
    expect(check.stale).toBe(false);
    expect(Math.abs(check.ageMs)).toBeLessThan(5);
    expect(check.missingHeartbeat).toBe(false);
  });

  it('heartbeat reports ok:false when the lock dir is gone', async () => {
    const dir = await tempDir();
    const store = makeStore(dir);
    const missing = await store.heartbeat('never-claimed');
    expect(missing.ok).toBe(false);
    expect(missing.reason).toBe('lock-missing');

    await store.claim('t1', 'worker:a');
    await store.release('t1');
    const lost = await store.heartbeat('t1');
    expect(lost.ok).toBe(false);
    expect(lost.reason).toBe('lock-missing');
  });

  it('rejects path-escaping ids and invalid options', async () => {
    const dir = await tempDir();
    const store = makeStore(dir);
    await expect(store.claim('../escape')).rejects.toThrow(/invalid taskId/);
    await expect(store.claim('a/b')).rejects.toThrow(/invalid taskId/);
    await expect(store.heartbeat('')).rejects.toThrow(/invalid taskId/);
    await expect(store.release('..')).rejects.toThrow(/invalid taskId/);
    expect(() => new ClaimStore({ dir, runId: 'bad/run' })).toThrow(/invalid runId/);
    expect(() => new ClaimStore({ dir, staleMs: -1 })).toThrow(/staleMs/);
    expect(() => new ClaimStore({})).toThrow(/claims dir/);
  });
});

describe('DELM-CORE-CARVE-V1 — claims: stale detection + takeover', () => {
  it('staleCheck flags a lock only once its heartbeat is older than staleMs', async () => {
    const dir = await tempDir();
    let clock = 1_700_000_000_000;
    const store = makeStore(dir, { now: () => clock, staleMs: 50 });
    await store.claim('t1', 'worker:a');

    clock += 20;
    let check = await store.staleCheck('t1');
    expect(check.exists).toBe(true);
    expect(check.stale).toBe(false);
    expect(Math.abs(check.ageMs - 20)).toBeLessThan(1);

    clock += 40; // total age 60 > 50
    check = await store.staleCheck('t1');
    expect(check.exists).toBe(true);
    expect(check.stale).toBe(true);
    expect(Math.abs(check.ageMs - 60)).toBeLessThan(1);
    expect(check.missingHeartbeat).toBe(false);

    const absent = await store.staleCheck('no-such-task');
    expect(absent.exists).toBe(false);
    expect(absent.stale).toBe(false);
  });

  it('a stale claim is taken over via atomic mv + fresh mkdir (injectable stale-ms)', async () => {
    const dir = await tempDir();
    let clock = 1_700_000_000_000;
    const opts = () => ({ dir, runId: 'run-1', now: () => clock, staleMs: 50 });
    const a = new ClaimStore(opts());
    const first = await a.claim('t1', 'worker:a');
    expect(first.status).toBe('claimed');

    clock += 100;
    const b = new ClaimStore(opts());
    const second = await b.claim('t1', 'worker:b');
    expect(second.status).toBe('claimed');
    expect(second.tookOver).toBe(true);
    expect(second.takenPath).toBeTruthy();
    expect(second.takenPath).toContain('t1.taken-');
    expect((await stat(second.takenPath)).isDirectory()).toBe(true);

    const runFiles = await readdir(path.join(dir, 'run-1'));
    expect(runFiles).toContain('t1.lock');
    expect(runFiles.some((f) => f.startsWith('t1.taken-'))).toBe(true);
    expect(b.readOwner('t1').label).toBe('worker:b');

    const fresh = await b.staleCheck('t1');
    expect(fresh.stale).toBe(false);
    expect(fresh.ageMs).toBeGreaterThanOrEqual(0);
    expect(fresh.ageMs).toBeLessThan(5);
  });

  it('works with the default 900 s threshold against a backdated hb mtime', async () => {
    const dir = await tempDir();
    const a = makeStore(dir);
    const b = makeStore(dir);
    await a.claim('t1', 'worker:a');
    const hbPath = a.heartbeatPath('t1');
    const old = new Date(Date.now() - (900_000 + 5_000));
    await utimes(hbPath, old, old);

    const check = await a.staleCheck('t1');
    expect(check.stale).toBe(true);
    expect(check.ageMs).toBeGreaterThan(900_000);

    const stolen = await b.takeover('t1', 'worker:b');
    expect(stolen.status).toBe('claimed');
    expect(stolen.tookOver).toBe(true);
    expect(b.readOwner('t1').label).toBe('worker:b');
  });

  it('a missing hb file reads as stealable (intended)', async () => {
    const dir = await tempDir();
    const a = makeStore(dir);
    const b = makeStore(dir);
    await a.claim('t1', 'worker:a');
    await rmEntry(a.heartbeatPath('t1'));

    const check = await a.staleCheck('t1');
    expect(check.exists).toBe(true);
    expect(check.stale).toBe(true);
    expect(check.missingHeartbeat).toBe(true);
    expect(check.ageMs).toBe(Infinity);

    const stolen = await b.claim('t1', 'worker:b');
    expect(stolen.status).toBe('claimed');
    expect(stolen.tookOver).toBe(true);
    expect(b.readOwner('t1').label).toBe('worker:b');
  });

  it('explicit takeover claims when no lock exists', async () => {
    const dir = await tempDir();
    const store = makeStore(dir);
    const res = await store.takeover('t1', 'worker:a');
    expect(res.status).toBe('claimed');
    expect(store.readOwner('t1').label).toBe('worker:a');
  });
});
