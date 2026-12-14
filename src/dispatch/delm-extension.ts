/**
 * delm-extension.ts — the pi extension for dispatch over pi (transport
 * inversion).
 *
 * pi facts encoded here (probe memo 2026-12-14, pinned pi 1.3.0 / CAP4):
 *   - A pi extension is a TS/JS module `export default function (pi) {
 *     pi.on('session_start', ...); pi.registerTool({ name, label, description,
 *     parameters, execute }); }`.
 *   - `parameters` accepts a plain JSON-schema object — no TypeBox import is
 *     needed (plain JSON schema as any).
 *   - A `session_start` hook creates the claim lock with an atomic non-
 *     recursive `mkdirSync(<claimDir>/<taskId>.lock)` (first-claim-wins: an
 *     EEXIST lock is left untouched — never mkdir -p the leaf) and writes the
 *     `hb` heartbeat file (`"<agent> <epochSeconds>"`).
 *   - `board_append` appends one board line with appendFileSync + '\n', re-arms
 *     the claim heartbeat (`hb` mtime via utimesSync), and returns
 *     `{ content:[{type:'text',...}], details:{appended:true, bytes},
 *        structuredContent:{appended:true, bytes} }`.
 *   - `submit_report` validates { status, summary }, writes the report JSON to
 *     `DELM_VERDICT_DIR/verdict-<timestamp>.json`, and returns
 *     `structuredContent { accepted:true, verdictPath, status }` plus
 *     `terminate: true` (ends the run; pi emits it inside tool_execution_end).
 *   - Custom tool results arrive in the JSON-mode event stream on
 *     `tool_execution_end` (toolName, result.structuredContent, terminate) —
 *     see collector.js route (a).
 *
 * Environment (read at call time, so a worker's env can be injected):
 *   DELM_CLAIM_DIR     claim base dir (the run's claims dir)
 *   DELM_TASK_ID       task id — lock dir is <DELM_CLAIM_DIR>/<DELM_TASK_ID>.lock
 *   DELM_CLAIM_AGENT   optional heartbeat label (default `worker:<taskId>`)
 *   DELM_BOARD         append-only board file path
 *   DELM_VERDICT_DIR   directory for verdict-<ts>.json files
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

export const BOARD_LINE_MAX = 2000;
export const SUBMIT_REPORT_STATUSES = Object.freeze([
  'done',
  'failed',
  'blocked',
  'claim-contested',
  'lost-race',
]);

export const BOARD_APPEND_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {
    line: { type: 'string', minLength: 1, maxLength: BOARD_LINE_MAX },
  },
  required: ['line'],
  additionalProperties: false,
});

export const SUBMIT_REPORT_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {
    status: { type: 'string', enum: [...SUBMIT_REPORT_STATUSES] },
    summary: { type: 'string', minLength: 1, maxLength: 8000 },
    files: { type: 'array', items: { type: 'string' } },
    boardEntriesAppended: { type: 'integer', minimum: 0 },
    claimReleased: { type: 'boolean' },
  },
  required: ['status', 'summary'],
  additionalProperties: true,
});

interface ClaimPaths {
  claimDir: string;
  taskId: string;
  lockDir: string;
  hbPath: string;
  agent: string;
}

let lastVerdictTimestamp = 0;

function nextVerdictTimestamp(): number {
  // Monotonic ms timestamp: two submit_report calls in the same millisecond
  // still get distinct verdict-<timestamp>.json files.
  const now = Date.now();
  lastVerdictTimestamp = now > lastVerdictTimestamp ? now : lastVerdictTimestamp + 1;
  return lastVerdictTimestamp;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function claimPaths(env: NodeJS.ProcessEnv = process.env): ClaimPaths | null {
  const claimDir = env.DELM_CLAIM_DIR || '';
  const taskId = env.DELM_TASK_ID || '';
  if (!claimDir || !taskId) return null;
  const lockDir = path.join(claimDir, `${taskId}.lock`);
  const hbPath = path.join(lockDir, 'hb');
  const agent = env.DELM_CLAIM_AGENT || `worker:${taskId}`;
  return { claimDir, taskId, lockDir, hbPath, agent };
}

function isErrno(err: unknown, code: string): boolean {
  return !!(err && typeof err === 'object' && (err as { code?: string }).code === code);
}

// session_start hook: atomic first-claim-wins lock mkdir + heartbeat write.
// An existing lock is left untouched (never overwrite another claimer's hb).
export function onSessionStart(): { claimed: boolean; lockDir?: string; hbPath?: string; reason?: string } {
  const c = claimPaths();
  if (!c) return { claimed: false, reason: 'no-claim-env' };
  mkdirSync(c.claimDir, { recursive: true });
  try {
    // Non-recursive mkdir of the leaf IS the atomic first-claim-wins test.
    mkdirSync(c.lockDir);
  } catch (err) {
    if (isErrno(err, 'EEXIST')) return { claimed: false, reason: 'contested' };
    throw err;
  }
  try {
    writeFileSync(c.hbPath, `${c.agent} ${nowSeconds()}\n`);
  } catch (err) {
    try {
      rmSync(c.lockDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup of an unarmed lock
    }
    throw err;
  }
  return { claimed: true, lockDir: c.lockDir, hbPath: c.hbPath };
}

// Re-arm the claim heartbeat: bump the hb file's mtime (the protocol
// heartbeat); if the lock exists but hb is missing, write a fresh one.
export function touchHeartbeat(env: NodeJS.ProcessEnv = process.env): boolean {
  const c = claimPaths(env);
  if (!c) return false;
  try {
    if (existsSync(c.hbPath)) {
      const now = new Date();
      utimesSync(c.hbPath, now, now);
      return true;
    }
    if (existsSync(c.lockDir)) {
      writeFileSync(c.hbPath, `${c.agent} ${nowSeconds()}\n`);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function validateBoardLine(params: unknown): string {
  const line = params && typeof params === 'object' ? (params as { line?: unknown }).line : undefined;
  if (typeof line !== 'string' || line.length < 1 || line.length > BOARD_LINE_MAX) {
    throw new Error(`board_append: line must be a string of length 1..${BOARD_LINE_MAX}`);
  }
  return line;
}

function validateReportParams(params: unknown): { status: string; summary: string; [key: string]: unknown } {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new Error('submit_report: params must be an object with status and summary');
  }
  const p = params as { status?: unknown; summary?: unknown };
  if (typeof p.status !== 'string' || !SUBMIT_REPORT_STATUSES.includes(p.status)) {
    throw new Error(`submit_report: status must be one of ${SUBMIT_REPORT_STATUSES.join('|')}`);
  }
  if (typeof p.summary !== 'string' || p.summary.length < 1) {
    throw new Error('submit_report: summary must be a non-empty string');
  }
  return params as { status: string; summary: string; [key: string]: unknown };
}

export const boardAppendTool = {
  name: 'board_append',
  label: 'Board Append',
  description:
    'Append ONE line to the shared delm board (append-only) and re-arm the claim heartbeat.',
  parameters: BOARD_APPEND_PARAMETERS,
  async execute(_toolCallId: string, params: unknown) {
    const line = validateBoardLine(params);
    const boardPath = process.env.DELM_BOARD || '';
    if (!boardPath) throw new Error('DELM_BOARD env not set');
    const payload = line.endsWith('\n') ? line : `${line}\n`;
    const boardDir = path.dirname(boardPath);
    if (boardDir && boardDir !== '.') mkdirSync(boardDir, { recursive: true });
    appendFileSync(boardPath, payload, 'utf8');
    const bytes = Buffer.byteLength(payload, 'utf8');
    touchHeartbeat();
    return {
      content: [{ type: 'text' as const, text: `appended ${bytes} bytes` }],
      details: { appended: true, bytes },
      structuredContent: { appended: true, bytes },
    };
  },
};

export const submitReportTool = {
  name: 'submit_report',
  label: 'Submit Report',
  description:
    'Submit the final structured worker report. Call exactly ONCE when the task is complete. ' +
    'status=done|failed|blocked|claim-contested|lost-race; summary is raw data, files lists changed paths.',
  parameters: SUBMIT_REPORT_PARAMETERS,
  async execute(_toolCallId: string, params: unknown) {
    const validated = validateReportParams(params);
    const verdictDir = process.env.DELM_VERDICT_DIR || '';
    if (!verdictDir) throw new Error('DELM_VERDICT_DIR env not set');
    mkdirSync(verdictDir, { recursive: true });
    const status = validated.status;
    const verdictPath = path.join(verdictDir, `verdict-${nextVerdictTimestamp()}.json`);
    writeFileSync(verdictPath, `${JSON.stringify({ ...validated, status }, null, 2)}\n`, 'utf8');
    return {
      content: [{ type: 'text' as const, text: `Report accepted (${status}). Verdict saved.` }],
      details: { accepted: true, verdictPath, status },
      structuredContent: { accepted: true, verdictPath, status },
      terminate: true,
    };
  },
};

export default function delmExtension(pi: any): void {
  if (!pi || typeof pi.on !== 'function' || typeof pi.registerTool !== 'function') {
    throw new Error('delm-extension requires a pi object with on() and registerTool()');
  }
  pi.registerTool(boardAppendTool);
  pi.registerTool(submitReportTool);
  pi.on('session_start', async () => onSessionStart());
}
