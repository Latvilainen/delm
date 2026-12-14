import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

import {
  runSpawnPool,
  buildPiInvocation,
  piBinary,
  defaultSpawnImpl,
  DEFAULT_CONCURRENCY,
  PI_MODE_ARGS,
  PI_SPAWN_STDIO,
} from './spawn-pool.js';

const ORIGINAL_PI_BIN = process.env.DELM_PI_BIN;

afterEach(() => {
  if (ORIGINAL_PI_BIN === undefined) delete process.env.DELM_PI_BIN;
  else process.env.DELM_PI_BIN = ORIGINAL_PI_BIN;
});

function makeFakeChild({ onKill } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn((signal) => {
    if (onKill) onKill(child, signal);
    return true;
  });
  return child;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('PI-WORKER-DISPATCH-V1 — spawn-pool concurrency', () => {
  it('runs n>=2 tasks concurrently; cap is never exceeded; result order is task order', async () => {
    const tasks = [
      { id: 'a', prompt: 'task-a' },
      { id: 'b', prompt: 'task-b' },
      { id: 'c', prompt: 'task-c' },
      { id: 'd', prompt: 'task-d' },
    ];
    const delays = { 'task-a': 45, 'task-b': 8, 'task-c': 25, 'task-d': 12 };
    let active = 0;
    let maxActive = 0;
    const seenInvocations = [];

    const spawnImpl = (command, args, spawnOptions) => {
      const prompt = args[args.length - 1];
      seenInvocations.push({ command, args: [...args], spawnOptions });
      active += 1;
      maxActive = Math.max(maxActive, active);
      const child = makeFakeChild();
      setTimeout(() => {
        child.stdout.emit('data', `${JSON.stringify({ type: 'session', prompt })}\n`);
        child.stdout.emit('data', Buffer.from(`${JSON.stringify({ type: 'agent_settled', aborted: false })}\n`));
        child.stderr.emit('data', `stderr:${prompt}`);
        active -= 1;
        child.emit('close', 0);
      }, delays[prompt]);
      return child;
    };

    process.env.DELM_PI_BIN = '/custom/pi';
    const results = await runSpawnPool(tasks, { concurrency: 2, spawnImpl });

    expect(results.map((r) => r.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(maxActive).toBe(2); // n >= 2 genuinely concurrent
    expect(maxActive).toBeGreaterThan(1);
    expect(active).toBe(0);

    for (const r of results) {
      expect(r.exitCode).toBe(0);
      expect(r.timedOut).toBe(false);
      expect(r.spawnError).toBeNull();
      expect(r.stdout).toContain('"type":"session"');
      expect(r.stdout).toContain('"type":"agent_settled"');
      expect(r.stderr).toMatch(/^stderr:task-/);
      expect(typeof r.durationMs).toBe('number');
      expect(r.durationMs).toBeGreaterThanOrEqual(0);
    }

    // Invocation shape: DELM_PI_BIN command, `--mode json -p <prompt>`,
    // stdio: ['ignore','pipe','pipe'] (the pi stdin-hang gotcha).
    expect(seenInvocations).toHaveLength(4);
    for (const inv of seenInvocations) {
      expect(inv.command).toBe('/custom/pi');
      expect(inv.args.slice(0, 3)).toEqual(['--mode', 'json', '-p']);
      expect(inv.spawnOptions.stdio).toEqual(['ignore', 'pipe', 'pipe']);
    }
  });

  it('respects the cap for a larger queue (max in flight === concurrency)', async () => {
    const tasks = Array.from({ length: 6 }, (_, i) => ({ id: `t${i}`, prompt: `p${i}` }));
    let active = 0;
    let maxActive = 0;
    const spawnImpl = () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const child = makeFakeChild();
      setTimeout(() => {
        active -= 1;
        child.stdout.emit('data', `${JSON.stringify({ type: 'ok', i: active })}\n`);
        child.emit('close', 0);
      }, 10);
      return child;
    };
    const results = await runSpawnPool(tasks, { concurrency: 3, spawnImpl });
    expect(maxActive).toBe(3);
    expect(results.map((r) => r.id)).toEqual(['t0', 't1', 't2', 't3', 't4', 't5']);
    expect(active).toBe(0);
  });

  it('concurrency=1 serializes tasks', async () => {
    let active = 0;
    let maxActive = 0;
    const spawnImpl = () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const child = makeFakeChild();
      setTimeout(() => {
        active -= 1;
        child.emit('close', 0);
      }, 5);
      return child;
    };
    const results = await runSpawnPool(
      [{ id: 'x', prompt: 'x' }, { id: 'y', prompt: 'y' }, { id: 'z', prompt: 'z' }],
      { concurrency: 1, spawnImpl },
    );
    expect(maxActive).toBe(1);
    expect(results).toHaveLength(3);
  });

  it('empty task list resolves to []', async () => {
    expect(await runSpawnPool([], { spawnImpl: () => makeFakeChild() })).toEqual([]);
  });

  it('default concurrency is 2', () => {
    expect(DEFAULT_CONCURRENCY).toBe(2);
    expect(PI_SPAWN_STDIO).toEqual(['ignore', 'pipe', 'pipe']);
    expect(PI_MODE_ARGS).toEqual(['--mode', 'json', '-p']);
  });
});

describe('PI-WORKER-DISPATCH-V1 — spawn-pool timeout and errors', () => {
  it('timeout kills the child with SIGTERM and marks timedOut', async () => {
    const spawnImpl = () => {
      const child = makeFakeChild({
        onKill: (c, signal) => {
          // A real child closes after SIGTERM.
          setTimeout(() => c.emit('close', null, signal), 1);
        },
      });
      return child;
    };
    const results = await runSpawnPool(
      [
        { id: 'slow', prompt: 'slow' },
        { id: 'fast', prompt: 'fast' },
      ],
      { concurrency: 2, spawnImpl, timeoutMs: 25 },
    );
    // Both never self-complete here; both time out and get SIGTERM.
    expect(results).toHaveLength(2);
    for (const r of results) {
      expect(r.timedOut).toBe(true);
      expect(r.exitCode).toBeNull();
    }
  });

  it('timeout of one task does not disturb a task that completes in time', async () => {
    const spawnImpl = (command, args) => {
      const prompt = args[args.length - 1];
      if (prompt === 'hang') {
        const child = makeFakeChild({
          onKill: (c) => setTimeout(() => c.emit('close', null, 'SIGTERM'), 1),
        });
        return child;
      }
      const child = makeFakeChild();
      setTimeout(() => {
        child.stdout.emit('data', '{"type":"message_end"}\n');
        child.emit('close', 0);
      }, 5);
      return child;
    };
    const results = await runSpawnPool(
      [
        { id: 'hang', prompt: 'hang' },
        { id: 'ok', prompt: 'ok' },
      ],
      { concurrency: 2, spawnImpl, timeoutMs: 20 },
    );
    expect(results[0].timedOut).toBe(true);
    expect(results[1].timedOut).toBe(false);
    expect(results[1].exitCode).toBe(0);
    expect(results[1].stdout).toBe('{"type":"message_end"}\n');
  });

  it('SIGKILL grace settles a child that ignores SIGTERM', async () => {
    const child = makeFakeChild({ onKill: () => {} });
    const results = await runSpawnPool([{ id: 'stuck', prompt: 'stuck' }], {
      concurrency: 1,
      timeoutMs: 15,
      killGraceMs: 15,
      spawnImpl: () => child,
    });
    expect(results[0].timedOut).toBe(true);
    const signals = child.kill.mock.calls.map((c) => c[0]);
    expect(signals[0]).toBe('SIGTERM');
    expect(signals).toContain('SIGKILL');
  });

  it('spawn error event becomes spawnError, never an unhandled crash', async () => {
    const spawnImpl = () => {
      const child = makeFakeChild();
      process.nextTick(() => {
        const err = new Error('spawn pi ENOENT');
        err.code = 'ENOENT';
        child.emit('error', err);
      });
      return child;
    };
    const results = await runSpawnPool([{ id: 'missing', prompt: 'p' }], { concurrency: 1, spawnImpl });
    expect(results[0].id).toBe('missing');
    expect(results[0].spawnError).toBeInstanceOf(Error);
    expect(results[0].spawnError.message).toContain('ENOENT');
    expect(results[0].exitCode).toBeNull();
    expect(results[0].timedOut).toBe(false);
  });

  it('a synchronous spawnImpl throw becomes spawnError', async () => {
    const spawnImpl = () => {
      throw new Error('boom');
    };
    const results = await runSpawnPool([{ id: 't', prompt: 'p' }], { concurrency: 1, spawnImpl });
    expect(results[0].spawnError).toBeInstanceOf(Error);
    expect(results[0].spawnError.message).toBe('boom');
  });

  it('non-zero exit codes and stderr are captured per task', async () => {
    const spawnImpl = () => {
      const child = makeFakeChild();
      setTimeout(() => {
        child.stderr.emit('data', 'Connection error.\n');
        child.emit('close', 1);
      }, 2);
      return child;
    };
    const results = await runSpawnPool([{ id: 'e', prompt: 'p' }], { concurrency: 1, spawnImpl });
    expect(results[0].exitCode).toBe(1);
    expect(results[0].stderr).toBe('Connection error.\n');
    expect(results[0].stdout).toBe('');
  });
});

describe('PI-WORKER-DISPATCH-V1 — pi invocation building', () => {
  it('builds `pi --mode json -p <prompt>` by default', () => {
    delete process.env.DELM_PI_BIN;
    const inv = buildPiInvocation({ id: 't', prompt: 'hello world' });
    expect(inv.command).toBe('pi');
    expect(inv.args).toEqual(['--mode', 'json', '-p', 'hello world']);
  });

  it('reads DELM_PI_BIN; command option and args prefix override', () => {
    process.env.DELM_PI_BIN = '/opt/pi';
    expect(piBinary({})).toBe('/opt/pi');
    expect(buildPiInvocation({ prompt: 'p' })).toEqual({
      command: '/opt/pi',
      args: ['--mode', 'json', '-p', 'p'],
    });
    const inv = buildPiInvocation(
      { prompt: 'p' },
      { command: '/x/pi', args: ['--tools', 'submit_report,board_append'] },
    );
    expect(inv).toEqual({
      command: '/x/pi',
      args: ['--tools', 'submit_report,board_append', '--mode', 'json', '-p', 'p'],
    });
  });

  it('defaultSpawnImpl is child_process.spawn (function)', () => {
    expect(typeof defaultSpawnImpl).toBe('function');
  });
});
