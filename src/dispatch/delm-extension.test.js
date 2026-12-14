import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import delmExtension, {
  onSessionStart,
  touchHeartbeat,
  boardAppendTool,
  submitReportTool,
  BOARD_APPEND_PARAMETERS,
  SUBMIT_REPORT_PARAMETERS,
} from './delm-extension.ts';

const ENV_KEYS = [
  'DELM_CLAIM_DIR',
  'DELM_TASK_ID',
  'DELM_CLAIM_AGENT',
  'DELM_BOARD',
  'DELM_VERDICT_DIR',
];

let savedEnv;
let tmpDir;

function fakePi() {
  const handlers = {};
  const tools = {};
  return {
    handlers,
    tools,
    on(name, fn) {
      (handlers[name] ||= []).push(fn);
    },
    registerTool(def) {
      tools[def.name] = def;
    },
  };
}

async function fire(pi, name, ...args) {
  for (const fn of pi.handlers[name] || []) {
    await fn(...args);
  }
}

beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'delm-dispatch-ext-'));
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

function makePi() {
  const pi = fakePi();
  delmExtension(pi);
  return pi;
}

describe('PI-WORKER-DISPATCH-V1 — delm-extension registration', () => {
  it('registers board_append + submit_report tools with plain JSON-schema parameters and a session_start hook', () => {
    const pi = makePi();
    expect(Object.keys(pi.tools).sort()).toEqual(['board_append', 'submit_report']);
    expect(pi.tools.board_append).toBe(boardAppendTool);
    expect(pi.tools.submit_report).toBe(submitReportTool);
    expect(pi.handlers.session_start).toHaveLength(1);

    // Plain JSON-schema object parameters — no TypeBox import.
    expect(BOARD_APPEND_PARAMETERS.type).toBe('object');
    expect(BOARD_APPEND_PARAMETERS.properties.line).toEqual({ type: 'string', minLength: 1, maxLength: 2000 });
    expect(BOARD_APPEND_PARAMETERS.required).toEqual(['line']);
    expect(pi.tools.board_append.parameters).toBe(BOARD_APPEND_PARAMETERS);

    expect(SUBMIT_REPORT_PARAMETERS.type).toBe('object');
    expect(SUBMIT_REPORT_PARAMETERS.required).toEqual(['status', 'summary']);
    expect(SUBMIT_REPORT_PARAMETERS.properties.status.enum).toEqual(
      expect.arrayContaining(['done', 'failed', 'blocked']),
    );
    expect(SUBMIT_REPORT_PARAMETERS.properties.summary.type).toBe('string');

    for (const tool of Object.values(pi.tools)) {
      expect(typeof tool.label).toBe('string');
      expect(typeof tool.description).toBe('string');
      expect(typeof tool.execute).toBe('function');
    }
  });

  it('rejects a non-pi object', () => {
    expect(() => delmExtension({})).toThrow();
  });
});

describe('PI-WORKER-DISPATCH-V1 — session_start claim lock + heartbeat', () => {
  beforeEach(() => {
    process.env.DELM_CLAIM_DIR = path.join(tmpDir, 'claims', 'piforkw5');
    process.env.DELM_TASK_ID = 'w0g0';
    process.env.DELM_CLAIM_AGENT = 'worker:w0g0';
  });

  it('creates the lock dir atomically and writes hb "<agent> <epochSeconds>"', async () => {
    const pi = makePi();
    await fire(pi, 'session_start', {}, {});

    const lockDir = path.join(process.env.DELM_CLAIM_DIR, 'w0g0.lock');
    const hbPath = path.join(lockDir, 'hb');
    expect(existsSync(lockDir)).toBe(true);
    expect(statSync(lockDir).isDirectory()).toBe(true);
    expect(existsSync(hbPath)).toBe(true);

    const hb = readFileSync(hbPath, 'utf8');
    expect(hb).toMatch(/^worker:w0g0 \d+\n$/);
    const epoch = Number(hb.trim().split(' ')[1]);
    expect(Math.abs(epoch - Math.floor(Date.now() / 1000))).toBeLessThanOrEqual(5);
  });

  it('defaults the hb agent to worker:<taskId> when DELM_CLAIM_AGENT is unset', async () => {
    delete process.env.DELM_CLAIM_AGENT;
    const pi = makePi();
    await fire(pi, 'session_start');
    const hb = readFileSync(path.join(process.env.DELM_CLAIM_DIR, 'w0g0.lock', 'hb'), 'utf8');
    expect(hb).toMatch(/^worker:w0g0 \d+\n$/);
  });

  it('second session_start on an existing lock is a no-op (first-claim-wins)', async () => {
    const lockDir = path.join(process.env.DELM_CLAIM_DIR, 'w0g0.lock');
    const hbPath = path.join(lockDir, 'hb');
    await fire(makePi(), 'session_start');
    expect(existsSync(hbPath)).toBe(true);

    // Simulate the first claimer's heartbeat content at an old mtime.
    writeFileSync(hbPath, 'first-claimer 1000\n');
    const old = new Date(1_000_000);
    utimesSync(hbPath, old, old);

    const pi2 = makePi();
    await fire(pi2, 'session_start');
    expect(readFileSync(hbPath, 'utf8')).toBe('first-claimer 1000\n');
    expect(Math.floor(statSync(hbPath).mtimeMs / 1000)).toBe(1000);
    expect(existsSync(lockDir)).toBe(true);

    const res = onSessionStart();
    expect(res.claimed).toBe(false);
    expect(res.reason).toBe('contested');
  });

  it('no-ops without claim env (no crash, no dirs)', async () => {
    delete process.env.DELM_CLAIM_DIR;
    delete process.env.DELM_TASK_ID;
    const pi = makePi();
    await fire(pi, 'session_start');
    const res = onSessionStart();
    expect(res.claimed).toBe(false);
    expect(res.reason).toBe('no-claim-env');
  });
});

describe('PI-WORKER-DISPATCH-V1 — board_append tool', () => {
  beforeEach(() => {
    process.env.DELM_CLAIM_DIR = path.join(tmpDir, 'claims');
    process.env.DELM_TASK_ID = 'w0g0';
    process.env.DELM_CLAIM_AGENT = 'worker:w0g0';
    process.env.DELM_BOARD = path.join(tmpDir, 'board.md');
  });

  it('appends the line with a newline, re-arms hb mtime, and returns typed bytes', async () => {
    const pi = makePi();
    await fire(pi, 'session_start');
    const hbPath = path.join(process.env.DELM_CLAIM_DIR, 'w0g0.lock', 'hb');
    expect(existsSync(hbPath)).toBe(true);
    const old = new Date(1_000_000);
    utimesSync(hbPath, old, old);
    const hbBefore = readFileSync(hbPath, 'utf8');

    writeFileSync(process.env.DELM_BOARD, '# board\n[ITEM] seed\n');
    const line = '[FACT] text=hello scope=test basis=unit refs=src/dispatch/';
    const res = await pi.tools.board_append.execute('call-1', { line });

    const content = readFileSync(process.env.DELM_BOARD, 'utf8');
    expect(content).toBe(`# board\n[ITEM] seed\n${line}\n`); // append-only, prior bytes preserved
    const expectedBytes = Buffer.byteLength(`${line}\n`, 'utf8');
    expect(res.structuredContent).toEqual({ appended: true, bytes: expectedBytes });
    expect(res.details).toEqual({ appended: true, bytes: expectedBytes });
    expect(Array.isArray(res.content)).toBe(true);
    expect(res.content[0].type).toBe('text');
    expect(typeof res.content[0].text).toBe('string');

    // hb mtime was re-armed; hb content untouched.
    expect(statSync(hbPath).mtimeMs).toBeGreaterThan(old.getTime());
    expect(readFileSync(hbPath, 'utf8')).toBe(hbBefore);
  });

  it('does not double the newline when the line already ends with one', async () => {
    const pi = makePi();
    const line = '[DONE] item=w0g0 summary=x refs=a\n';
    const res = await pi.tools.board_append.execute('call-2', { line });
    const content = readFileSync(process.env.DELM_BOARD, 'utf8');
    expect(content).toBe(line);
    expect(res.structuredContent).toEqual({ appended: true, bytes: Buffer.byteLength(line, 'utf8') });
  });

  it('creates the board file/dir when missing and works without a claim env', async () => {
    delete process.env.DELM_CLAIM_DIR;
    delete process.env.DELM_TASK_ID;
    process.env.DELM_BOARD = path.join(tmpDir, 'nested', 'board.md');
    const res = await boardAppendTool.execute('call-3', { line: '[FACT] x' });
    expect(res.structuredContent.appended).toBe(true);
    expect(readFileSync(process.env.DELM_BOARD, 'utf8')).toBe('[FACT] x\n');
  });

  it('rejects empty/over-long/missing lines and a missing DELM_BOARD', async () => {
    await expect(boardAppendTool.execute('c', { line: '' })).rejects.toThrow();
    await expect(boardAppendTool.execute('c', { line: 'x'.repeat(2001) })).rejects.toThrow();
    await expect(boardAppendTool.execute('c', {})).rejects.toThrow();
    delete process.env.DELM_BOARD;
    await expect(boardAppendTool.execute('c', { line: 'ok' })).rejects.toThrow(/DELM_BOARD/);
  });

  it('touchHeartbeat re-arms mtime only when a lock exists', () => {
    const hbPath = path.join(process.env.DELM_CLAIM_DIR, 'w0g0.lock', 'hb');
    expect(touchHeartbeat()).toBe(false);
    onSessionStart();
    utimesSync(hbPath, new Date(1_000_000), new Date(1_000_000));
    expect(touchHeartbeat()).toBe(true);
    expect(statSync(hbPath).mtimeMs).toBeGreaterThan(1_000_000);
  });
});

describe('PI-WORKER-DISPATCH-V1 — submit_report tool', () => {
  beforeEach(() => {
    process.env.DELM_VERDICT_DIR = path.join(tmpDir, 'verdicts');
  });

  it('writes verdict-<timestamp>.json, returns structuredContent + terminate:true', async () => {
    const pi = makePi();
    const params = {
      status: 'done',
      summary: 'raw data: 3 tests green',
      files: ['src/dispatch/index.js'],
      boardEntriesAppended: 2,
      claimReleased: false,
    };
    const res = await pi.tools.submit_report.execute('call-9', params);

    expect(res.terminate).toBe(true);
    expect(res.structuredContent.accepted).toBe(true);
    expect(res.structuredContent.status).toBe('done');
    expect(res.details).toEqual(res.structuredContent);
    expect(res.structuredContent.verdictPath.startsWith(process.env.DELM_VERDICT_DIR)).toBe(true);
    expect(path.basename(res.structuredContent.verdictPath)).toMatch(/^verdict-\d+\.json$/);
    expect(existsSync(res.structuredContent.verdictPath)).toBe(true);
    expect(JSON.parse(readFileSync(res.structuredContent.verdictPath, 'utf8'))).toEqual(params);
    expect(Array.isArray(res.content)).toBe(true);
    expect(res.content[0].type).toBe('text');
  });

  it('creates the verdict dir if missing and writes distinct files per report', async () => {
    const res1 = await submitReportTool.execute('c1', { status: 'failed', summary: 'one' });
    const res2 = await submitReportTool.execute('c2', { status: 'blocked', summary: 'two' });
    expect(existsSync(res1.structuredContent.verdictPath)).toBe(true);
    expect(existsSync(res2.structuredContent.verdictPath)).toBe(true);
    expect(res1.structuredContent.status).toBe('failed');
    expect(res2.structuredContent.status).toBe('blocked');
    expect(res1.structuredContent.verdictPath).not.toBe(res2.structuredContent.verdictPath);
  });

  it('validates status and summary', async () => {
    await expect(submitReportTool.execute('c', { status: 'bogus', summary: 'x' })).rejects.toThrow();
    await expect(submitReportTool.execute('c', { status: 'done', summary: '' })).rejects.toThrow();
    await expect(submitReportTool.execute('c', { status: 'done' })).rejects.toThrow();
    await expect(submitReportTool.execute('c', { summary: 'x' })).rejects.toThrow();
    await expect(submitReportTool.execute('c', null)).rejects.toThrow();
  });

  it('throws when DELM_VERDICT_DIR is unset', async () => {
    delete process.env.DELM_VERDICT_DIR;
    await expect(submitReportTool.execute('c', { status: 'done', summary: 'x' })).rejects.toThrow(/DELM_VERDICT_DIR/);
  });
});
