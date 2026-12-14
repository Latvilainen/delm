// PI-WORKER-DISPATCH-V1 — concurrent headless pi worker-session spawn pool.
//
// The transport layer over pi's runtime. Each task runs one one-shot pi
// session in JSON event-stream mode:
//
//   pi --mode json -p '<prompt>'
//
// pi facts encoded here (probe memo 2026-12-14, pinned pi 1.3.0):
//   - `--mode json` writes a JSONL event stream to stdout (stderr separate).
//     The stream is the source of truth for success/failure (see failure.js —
//     JSON mode exits 0 even when the assistant response has stopReason:error).
//   - pi hangs on an open non-TTY stdin pipe -> spawn with
//     stdio: ['ignore', 'pipe', 'pipe'] (the `< /dev/null` equivalent).
//   - the `pi` binary path is configurable via env DELM_PI_BIN (default: `pi`).
//   - concurrency-capped pool: at most `concurrency` sessions in flight
//     (default 2); n >= 2 concurrent pi sessions are allowed and the task
//     queue drains as slots free. Result order always matches task order.
//   - timeoutMs -> SIGTERM the child and mark `timedOut: true` (a SIGKILL
//     grace after killGraceMs, default 1000 ms, if the child does not close).
//   - a spawn error ('error' event / ENOENT / synchronous throw) becomes a
//     `spawnError` result — never an unhandled crash.
//
// Returns [{ id, stdout, stderr, exitCode, timedOut, spawnError, durationMs }]
// in task order regardless of completion order.
//
// options: {
//   concurrency = 2, spawnImpl, command, args, cwd, env, timeoutMs, killGraceMs
// }
// - `spawnImpl(command, args, spawnOptions)` mirrors child_process.spawn; the
//   default is child_process.spawn. Inject a fake in hermetic tests.
// - `command` overrides the binary (else env DELM_PI_BIN, else `pi`).
// - `args` is an optional prefix of extra pi flags placed before
//   `--mode json -p <prompt>` (e.g. ['--tools', 'submit_report,board_append']).

import { spawn as nodeSpawn } from 'node:child_process';

export const DEFAULT_CONCURRENCY = 2;
export const PI_MODE_ARGS = Object.freeze(['--mode', 'json', '-p']);
export const PI_SPAWN_STDIO = Object.freeze(['ignore', 'pipe', 'pipe']);
export const DEFAULT_KILL_GRACE_MS = 1_000;

export function piBinary(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof opts.command === 'string' && opts.command.length > 0) return opts.command;
  const fromEnv = process.env.DELM_PI_BIN;
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;
  return 'pi';
}

export function buildPiInvocation(task, options = {}) {
  const command = piBinary(options);
  const opts = options && typeof options === 'object' ? options : {};
  const extra = Array.isArray(opts.args) ? opts.args.map(String) : [];
  const rawPrompt = task && task.prompt !== undefined && task.prompt !== null ? task.prompt : '';
  return { command, args: [...extra, ...PI_MODE_ARGS, String(rawPrompt)] };
}

export function defaultSpawnImpl(command, args, spawnOptions) {
  return nodeSpawn(command, args, spawnOptions);
}

function normalizeConcurrency(value) {
  if (value === undefined || value === null) return DEFAULT_CONCURRENCY;
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_CONCURRENCY;
  return Math.max(1, Math.floor(n));
}

function chunkToString(chunk) {
  if (typeof chunk === 'string') return chunk;
  if (Buffer.isBuffer(chunk)) return chunk.toString('utf8');
  return String(chunk);
}

function runOneTask(task, options, spawnImpl) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const result = {
      id: task && task.id !== undefined ? task.id : null,
      stdout: '',
      stderr: '',
      exitCode: null,
      timedOut: false,
      spawnError: null,
      durationMs: 0,
    };

    let settled = false;
    let timeoutTimer = null;
    let killTimer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      result.durationMs = Date.now() - startedAt;
      resolve(result);
    };

    const { command, args } = buildPiInvocation(task, options);
    const spawnOptions = {
      cwd: options.cwd,
      env: options.env === undefined ? process.env : options.env,
      stdio: [...PI_SPAWN_STDIO],
    };

    let child;
    try {
      child = spawnImpl(command, args, spawnOptions);
    } catch (err) {
      result.spawnError = err || new Error('spawn failed');
      finish();
      return;
    }
    if (!child || typeof child.on !== 'function') {
      result.spawnError = new Error('spawnImpl did not return a child process');
      finish();
      return;
    }

    child.on('error', (err) => {
      if (settled) return;
      result.spawnError = err || new Error('spawn error');
      finish();
    });

    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (chunk) => {
        result.stdout += chunkToString(chunk);
      });
      child.stdout.on('error', () => {});
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (chunk) => {
        result.stderr += chunkToString(chunk);
      });
      child.stderr.on('error', () => {});
    }

    child.on('exit', (code) => {
      if (typeof code === 'number') result.exitCode = code;
    });

    child.on('close', (code) => {
      if (!settled) {
        if (typeof code === 'number') result.exitCode = code;
        finish();
      }
    });

    const timeoutMs = options.timeoutMs;
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        result.timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // The child is already gone — close/error will settle the task.
        }
        if (settled) return;
        const grace =
          typeof options.killGraceMs === 'number' && Number.isFinite(options.killGraceMs) && options.killGraceMs >= 0
            ? options.killGraceMs
            : DEFAULT_KILL_GRACE_MS;
        killTimer = setTimeout(() => {
          if (settled) return;
          try {
            child.kill('SIGKILL');
          } catch {
            // Already gone.
          }
          finish();
        }, grace);
      }, timeoutMs);
    }
  });
}

export async function runSpawnPool(tasks, options = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  if (list.length === 0) return [];
  const opts = options && typeof options === 'object' ? options : {};
  const concurrency = normalizeConcurrency(opts.concurrency);
  const spawnImpl = typeof opts.spawnImpl === 'function' ? opts.spawnImpl : defaultSpawnImpl;
  const results = new Array(list.length);
  let nextIndex = 0;

  const lane = async () => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= list.length) return;
      results[index] = await runOneTask(list[index], opts, spawnImpl);
    }
  };

  const laneCount = Math.min(concurrency, list.length);
  await Promise.all(Array.from({ length: laneCount }, () => lane()));
  return results;
}

export default runSpawnPool;
