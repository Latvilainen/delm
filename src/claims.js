// DELM-CORE-CARVE-V1 — claim semantics (frozen-copy port of the engine's
// atomic file-lock claim protocol).
//
// Layout (the same the live-proven engine's worker prompts instruct):
//
//   <claimsDir>/<runId>/<taskId>.lock        the lock dir — mkdir IS the claim
//   <claimsDir>/<runId>/<taskId>.lock/hb     heartbeat file; its mtime is
//                                            re-armed on every board append
//
// Rules:
//   - First claim wins: a non-recursive mkdir of the lock dir is the atomic
//     test. Exit 0 (no throw) = claimed.
//   - Heartbeat: the hb file's mtime is touched on every board append.
//   - Stale after staleMs (default 900_000 ms = 900 s): an existing lock whose
//     hb mtime is older than staleMs is stealable. A MISSING hb file reads as
//     stealable (intended: an agent that died before arming the heartbeat must
//     not hold the task forever).
//   - Takeover: atomic same-fs `rename` of the stale lock dir to
//     <taskId>.taken-<ts>-<rand>, then a fresh non-recursive mkdir + hb. If
//     the rename fails because another stealer won (or the lock vanished), the
//     worker rechecks ONCE by racing a fresh mkdir; losing that race is
//     `lost-race`.
//   - Release: rm -rf the lock dir.
//
// Result statuses of claim(): `claimed` | `contested` | `lost-race`.
//   claimed    — this caller now holds the lock.
//   contested  — the lock is held and its heartbeat is fresh; do NO work.
//   lost-race  — a stale-takeover race was lost (another stealer won); do NO work.
//
// The filesystem critical sections are synchronous (mkdirSync / renameSync /
// writeFileSync) so two in-process concurrent callers can never interleave
// between creating the lock dir and writing its heartbeat; across processes
// the atomicity comes from mkdir(2) and rename(2) themselves. No network, no
// database, no external service.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const DEFAULT_STALE_MS = 900_000;

export const CLAIM_STATUS = Object.freeze({
  CLAIMED: 'claimed',
  CONTESTED: 'contested',
  LOST_RACE: 'lost-race',
});

const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;

function assertSafeId(name, value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value === '.' ||
    value === '..' ||
    !SAFE_ID_RE.test(value)
  ) {
    throw new Error(`invalid ${name}: ${String(value)} (allowed: [A-Za-z0-9._-]+)`);
  }
  return value;
}

function normalizeAgent(agent) {
  return typeof agent === 'string' && agent.trim().length > 0 ? agent.trim() : 'worker';
}

export class ClaimStore {
  constructor(options = {}) {
    const { dir, runId = 'default', staleMs = DEFAULT_STALE_MS, now = Date.now } = options;
    if (typeof dir !== 'string' || dir.trim().length === 0) {
      throw new Error('ClaimStore requires a claims dir');
    }
    if (typeof staleMs !== 'number' || !Number.isFinite(staleMs) || staleMs < 0) {
      throw new Error('ClaimStore staleMs must be a non-negative finite number');
    }
    if (typeof now !== 'function') {
      throw new Error('ClaimStore now must be a function returning epoch milliseconds');
    }
    this.dir = path.resolve(dir);
    this.runId = assertSafeId('runId', runId);
    this.staleMs = staleMs;
    this.now = now;
    this.runDir = path.join(this.dir, this.runId);
  }

  lockDir(taskId) {
    const id = assertSafeId('taskId', taskId);
    return path.join(this.runDir, `${id}.lock`);
  }

  heartbeatPath(taskId) {
    return path.join(this.lockDir(taskId), 'hb');
  }

  // Read the hb file's content: "<label> <epoch-seconds>".
  readOwner(taskId) {
    const hb = this.heartbeatPath(taskId);
    try {
      const raw = readFileSync(hb, 'utf8').trim();
      if (!raw) return null;
      const idx = raw.lastIndexOf(' ');
      if (idx === -1) return { label: raw, at: null };
      const at = Number(raw.slice(idx + 1));
      return { label: raw.slice(0, idx), at: Number.isFinite(at) ? at : null };
    } catch (_) {
      return null;
    }
  }

  // Sync atomic fresh-lock creation: mkdir + hb write in one non-yielding
  // block. Returns the claimed result, or null when the lock already exists.
  _tryCreateLock(taskId, label) {
    mkdirSync(this.runDir, { recursive: true });
    const lock = this.lockDir(taskId);
    try {
      mkdirSync(lock); // non-recursive: EEXIST when another claim holds it
    } catch (err) {
      if (err && err.code === 'EEXIST') return null;
      throw err;
    }
    const at = this.now();
    const hb = path.join(lock, 'hb');
    writeFileSync(hb, `${label} ${Math.floor(at / 1000)}\n`, 'utf8');
    const date = new Date(at);
    utimesSync(hb, date, date);
    return {
      status: CLAIM_STATUS.CLAIMED,
      taskId,
      agent: label,
      lockDir: lock,
      heartbeatAt: at,
    };
  }

  _staleCheckSync(taskId) {
    const lock = this.lockDir(taskId);
    if (!existsSync(lock)) {
      return {
        taskId,
        lockDir: lock,
        exists: false,
        stale: false,
        ageMs: null,
        mtimeMs: null,
        missingHeartbeat: false,
      };
    }
    const hb = path.join(lock, 'hb');
    let st;
    try {
      st = statSync(hb);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        // Missing heartbeat reads as stealable — intended.
        return {
          taskId,
          lockDir: lock,
          exists: true,
          stale: true,
          ageMs: Infinity,
          mtimeMs: null,
          missingHeartbeat: true,
        };
      }
      throw err;
    }
    const ageMs = this.now() - st.mtimeMs;
    return {
      taskId,
      lockDir: lock,
      exists: true,
      stale: ageMs > this.staleMs,
      ageMs,
      mtimeMs: st.mtimeMs,
      missingHeartbeat: false,
    };
  }

  // Stale check: is the held lock stealable? A missing lock is not stale
  // (exists=false); a held lock with a missing hb is stale (missingHeartbeat).
  async staleCheck(taskId) {
    return this._staleCheckSync(assertSafeId('taskId', taskId));
  }

  // Attempt to claim taskId. Atomic first-claim-wins.
  async claim(taskId, agent = 'worker') {
    const id = assertSafeId('taskId', taskId);
    const label = normalizeAgent(agent);

    const created = this._tryCreateLock(id, label);
    if (created) return created;

    const check = this._staleCheckSync(id);
    if (!check.exists) {
      // The lock vanished between mkdir EEXIST and the stale check (released
      // or taken over). Recheck ONCE: race to create a fresh lock.
      const again = this._tryCreateLock(id, label);
      if (again) return { ...again, rechecked: true };
      return {
        status: CLAIM_STATUS.LOST_RACE,
        taskId: id,
        agent: label,
        lockDir: this.lockDir(id),
        rechecked: true,
        reason: 'lock-recreated-during-recheck',
      };
    }
    if (!check.stale) {
      return {
        status: CLAIM_STATUS.CONTESTED,
        taskId: id,
        agent: label,
        lockDir: check.lockDir,
        owner: this.readOwner(id),
        ageMs: check.ageMs,
        stale: false,
      };
    }
    return this._takeoverStale(id, label);
  }

  // Explicit takeover entry point: steals ONLY a stale lock (or claims when
  // no lock exists). A fresh lock is never stolen — returns contested.
  async takeover(taskId, agent = 'worker') {
    const id = assertSafeId('taskId', taskId);
    const label = normalizeAgent(agent);
    const check = this._staleCheckSync(id);
    if (!check.exists) {
      const fresh = this._tryCreateLock(id, label);
      if (fresh) return fresh;
      return {
        status: CLAIM_STATUS.LOST_RACE,
        taskId: id,
        agent: label,
        lockDir: this.lockDir(id),
        reason: 'lock-created-during-takeover',
      };
    }
    if (!check.stale) {
      return {
        status: CLAIM_STATUS.CONTESTED,
        taskId: id,
        agent: label,
        lockDir: check.lockDir,
        owner: this.readOwner(id),
        ageMs: check.ageMs,
        stale: false,
      };
    }
    return this._takeoverStale(id, label);
  }

  // Atomic same-fs rename of the stale lock to <taskId>.taken-<ts>-<rand>,
  // then a fresh mkdir + hb. Rename failure (another stealer won) triggers
  // ONE recheck: race a fresh mkdir; losing it is lost-race.
  _takeoverStale(taskId, label) {
    const lock = this.lockDir(taskId);
    const ts = Math.floor(this.now() / 1000);
    const rand = randomBytes(3).toString('hex');
    const takenPath = path.join(path.dirname(lock), `${taskId}.taken-${ts}-${rand}`);
    try {
      renameSync(lock, takenPath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'EEXIST' || err.code === 'ENOTEMPTY')) {
        // Another stealer won the rename, or the lock vanished. Recheck ONCE.
        const fresh = this._tryCreateLock(taskId, label);
        if (fresh) return { ...fresh, rechecked: true, tookOver: false };
        return {
          status: CLAIM_STATUS.LOST_RACE,
          taskId,
          agent: label,
          lockDir: lock,
          rechecked: true,
          reason: 'takeover-race-lost',
        };
      }
      throw err;
    }
    const fresh = this._tryCreateLock(taskId, label);
    if (fresh) return { ...fresh, tookOver: true, takenPath };
    return {
      status: CLAIM_STATUS.LOST_RACE,
      taskId,
      agent: label,
      lockDir: lock,
      takenPath,
      reason: 'fresh-mkdir-race-lost',
    };
  }

  // Re-arm the heartbeat mtime. Returns ok:false when the lock dir is gone
  // (the claim was lost) — the caller must stop working on the task.
  async heartbeat(taskId, agent) {
    const id = assertSafeId('taskId', taskId);
    const lock = this.lockDir(id);
    if (!existsSync(lock)) {
      return { ok: false, taskId: id, lockDir: lock, reason: 'lock-missing' };
    }
    const hb = path.join(lock, 'hb');
    const at = this.now();
    const date = new Date(at);
    if (!existsSync(hb)) {
      writeFileSync(hb, `${normalizeAgent(agent)} ${Math.floor(at / 1000)}\n`, 'utf8');
    }
    utimesSync(hb, date, date);
    return { ok: true, taskId: id, lockDir: lock, heartbeatAt: at };
  }

  // Release the lock: rm -rf the lock dir.
  async release(taskId) {
    const id = assertSafeId('taskId', taskId);
    const lock = this.lockDir(id);
    const existed = existsSync(lock);
    rmSync(lock, { recursive: true, force: true });
    return { released: existed, taskId: id, lockDir: lock };
  }
}
