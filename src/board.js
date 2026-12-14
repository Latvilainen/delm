// DELM-CORE-CARVE-V1 — the append-only board protocol (frozen-copy port).
//
// The shared board is an append-only markdown log of one-line entries. Every
// entry is a kind tag followed by key=value fields, in the same forms the
// live-proven reference engine pins:
//
//   [ITEM] id=<taskId> subject=<goal name> detail=<text>
//   [CLAIM] item=<taskId> agent=<label>
//   [FACT] text=<finding <=400c> scope=<area <=120c> basis=<observation <=200c> refs=<repo paths>
//   [FAIL] text=<contradicted approach <=400c> scope=<area <=120c> basis=<what failed <=200c> refs=<repo paths>
//   [DONE] item=<taskId> summary=<<=800c> refs=<repo paths>
//   [FLAG] item=<taskId> why=<governance envelope breach>
//   [ABORT] run=<runId> reason=<clean abort stamp>
//
// Append-only law: this module has NO rewrite/delete path. `appendEntry` /
// `appendEntries` only ever append bytes at the end of the file. refs carry
// repo paths BY REFERENCE — never inline file content.
//
// Prompt char targets inherited from the engine: FACT/FAIL text <=400,
// scope <=120, basis <=200; DONE summary <=800. `renderEntry` clips fields to
// those limits (one line per entry; newlines collapse; double quotes are
// neutralized to single quotes, matching the engine's one-line sanitizer).
//
// The engine's board lines carry no `item=` on FACT/FAIL. We parse and render
// an OPTIONAL `item=` on FACT/FAIL for multi-task attribution; when absent the
// line renders byte-identically to the engine form and `selectTaskEntries`
// treats unattributed FACT/FAIL lines as grounding for the queried task.
//
// Unknown or garbled lines never crash a parse: lines that are not a known
// `[KIND] ...` entry come back as `{ kind: 'UNKNOWN', fields: {}, raw }`;
// blank lines and `#` comments are skipped.

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

export const BOARD_ENTRY_KINDS = Object.freeze([
  'ITEM',
  'CLAIM',
  'FACT',
  'FAIL',
  'DONE',
  'FLAG',
  'ABORT',
]);

// Canonical field order per kind (also the render order). `item` is optional
// on FACT/FAIL for multi-task attribution.
export const ENTRY_FIELDS = Object.freeze({
  ITEM: Object.freeze(['id', 'subject', 'detail']),
  CLAIM: Object.freeze(['item', 'agent']),
  FACT: Object.freeze(['item', 'text', 'scope', 'basis', 'refs']),
  FAIL: Object.freeze(['item', 'text', 'scope', 'basis', 'refs']),
  DONE: Object.freeze(['item', 'summary', 'refs']),
  FLAG: Object.freeze(['item', 'why']),
  ABORT: Object.freeze(['run', 'reason']),
});

export const REQUIRED_FIELDS = Object.freeze({
  ITEM: Object.freeze(['id', 'subject']),
  CLAIM: Object.freeze(['item', 'agent']),
  FACT: Object.freeze(['text']),
  FAIL: Object.freeze(['text']),
  DONE: Object.freeze(['item', 'summary']),
  FLAG: Object.freeze(['item', 'why']),
  ABORT: Object.freeze(['run', 'reason']),
});

// Field caps from the engine prompts: FACT text <=400 / scope <=120 /
// basis <=200; DONE summary <=800. FAIL mirrors FACT.
export const FIELD_LIMITS = Object.freeze({
  FACT: Object.freeze({ text: 400, scope: 120, basis: 200 }),
  FAIL: Object.freeze({ text: 400, scope: 120, basis: 200 }),
  DONE: Object.freeze({ summary: 800 }),
});

const BRACKET_RE = /^\s*\[([A-Za-z]+)\]\s*(.*)$/;

function normalizeKind(kind) {
  return String(kind == null ? '' : kind).trim().toUpperCase();
}

// One-line sanitizer + clipper (port of the engine's q() discipline):
// collapse newlines/tabs to spaces, neutralize double quotes, trim, clip to
// `max` with a trailing ellipsis when capped.
export function clipField(value, max) {
  if (value === undefined || value === null) return '';
  let text = String(value)
    .replace(/"/g, "'")
    .replace(/\s*[\r\n\t]+\s*/g, ' ')
    .trim();
  if (typeof max === 'number' && Number.isFinite(max) && max > 0 && text.length > max) {
    text = max === 1 ? '…' : `${text.slice(0, max - 1)}…`;
  }
  return text;
}

// Render ONE entry line (no trailing newline). Throws on an unknown kind or a
// missing required field — the caller's bug, never silently dropped.
export function renderEntry(kind, fields = {}) {
  const k = normalizeKind(kind);
  const order = ENTRY_FIELDS[k];
  if (!order) {
    throw new Error(`unknown board entry kind: ${String(kind)} (allowed: ${BOARD_ENTRY_KINDS.join(', ')})`);
  }
  const f = fields && typeof fields === 'object' && !Array.isArray(fields) ? fields : {};
  for (const req of REQUIRED_FIELDS[k]) {
    const v = f[req];
    const empty =
      v === undefined ||
      v === null ||
      (typeof v === 'string' && v.trim().length === 0) ||
      (Array.isArray(v) && v.length === 0);
    if (empty) throw new Error(`[${k}] entry requires field "${req}"`);
  }
  const limits = FIELD_LIMITS[k] || {};
  const parts = [];
  for (const key of order) {
    const raw = f[key];
    if (raw === undefined || raw === null) continue;
    let value;
    if (Array.isArray(raw)) {
      value = clipField(
        raw.map((item) => clipField(item)).filter((item) => item.length > 0).join(', '),
        limits[key],
      );
    } else {
      value = clipField(raw, limits[key]);
    }
    if (value === '') continue;
    parts.push(`${key}=${value}`);
  }
  return `[${k}] ${parts.join(' ')}`.trimEnd();
}

// Parse ONE board line. Never throws. Blank line -> null. A line that is not
// a known `[KIND] ...` entry -> { kind: 'UNKNOWN', fields: {}, raw }.
export function parseEntry(line) {
  const raw = String(line == null ? '' : line).trim();
  if (!raw) return null;
  const m = BRACKET_RE.exec(raw);
  if (!m) return { kind: 'UNKNOWN', fields: {}, raw };
  const kind = m[1].toUpperCase();
  const order = ENTRY_FIELDS[kind];
  if (!order) return { kind: 'UNKNOWN', fields: {}, raw };
  const body = m[2] || '';
  const fields = {};
  for (const key of order) fields[key] = '';

  // Position-aware key=value scan in canonical order: each value runs from
  // its key marker to the next key marker (so values may contain spaces,
  // paths, commas, and even text).
  const positions = [];
  let cursor = 0;
  for (const key of order) {
    const re = new RegExp(`(^|\\s)${key}=`, 'g');
    re.lastIndex = cursor;
    const mm = re.exec(body);
    if (!mm) continue;
    const keyPos = mm.index + (mm[1] ? mm[1].length : 0);
    const valueStart = mm.index + mm[0].length;
    positions.push({ key, keyPos, valueStart });
    cursor = valueStart;
  }
  for (let i = 0; i < positions.length; i++) {
    const cur = positions[i];
    const valueEnd = i + 1 < positions.length ? positions[i + 1].keyPos : body.length;
    fields[cur.key] = body.slice(cur.valueStart, valueEnd).trim();
  }
  return { kind, fields, raw };
}

// Parse a whole board text into entries. Blank lines and `#` comment lines
// are skipped; garbled lines come back as UNKNOWN entries (never a throw).
export function parseBoard(text) {
  const entries = [];
  const source = String(text == null ? '' : text);
  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parsed = parseEntry(trimmed);
    if (parsed) entries.push(parsed);
  }
  return entries;
}

// Append ONE entry to a board file. Append-only: the file is opened with the
// 'a' flag; existing bytes are never rewritten or truncated. The parent
// directory is created if missing. Returns the rendered line and byte count.
export async function appendEntry(boardPath, kind, fields = {}) {
  const line = renderEntry(kind, fields);
  const payload = `${line}\n`;
  await mkdir(path.dirname(path.resolve(boardPath)), { recursive: true });
  await appendFile(boardPath, payload, { encoding: 'utf8', flag: 'a' });
  return {
    boardPath,
    kind: normalizeKind(kind),
    line,
    bytes: Buffer.byteLength(payload, 'utf8'),
  };
}

// Append SEVERAL entries in one append call. Entries are `{ kind, fields }`
// objects or `[kind, fields]` tuples. Append-only, same as appendEntry.
export async function appendEntries(boardPath, entries = []) {
  if (!Array.isArray(entries)) throw new Error('appendEntries expects an array of entries');
  const lines = entries.map((entry) => {
    if (Array.isArray(entry)) return renderEntry(entry[0], entry[1] || {});
    if (entry && typeof entry === 'object') return renderEntry(entry.kind, entry.fields || entry);
    throw new Error('appendEntries entry must be { kind, fields } or [kind, fields]');
  });
  const payload = lines.map((line) => `${line}\n`).join('');
  await mkdir(path.dirname(path.resolve(boardPath)), { recursive: true });
  await appendFile(boardPath, payload, { encoding: 'utf8', flag: 'a' });
  return { boardPath, lines, bytes: Buffer.byteLength(payload, 'utf8') };
}

// Read + parse a board file. A missing board reads as [] (no entries yet).
export async function readBoard(boardPath) {
  try {
    const text = await readFile(boardPath, 'utf8');
    return parseBoard(text);
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
}

// Strict attribution listing: entries whose `fields.item` or `fields.id`
// equals itemId. Engine-format FACT/FAIL lines (no item field) are excluded
// here — use `selectTaskEntries` for task grounding.
export function listEntriesByItem(entries, itemId) {
  if (!Array.isArray(entries)) return [];
  const id = itemId === undefined || itemId === null ? '' : String(itemId);
  if (!id) return [];
  return entries.filter(
    (e) =>
      e &&
      typeof e === 'object' &&
      e.kind !== 'UNKNOWN' &&
      e.fields &&
      (e.fields.item === id || e.fields.id === id),
  );
}

// Task-scoped selection for grounding: attributed entries (id/item match)
// PLUS unattributed FACT/FAIL lines (the engine's FACT/FAIL form carries no
// item field). Unknown lines are always excluded. With no taskId, all known
// entries are returned.
export function selectTaskEntries(entries, taskId) {
  if (!Array.isArray(entries)) return [];
  const known = entries.filter(
    (e) => e && typeof e === 'object' && typeof e.kind === 'string' && e.kind !== 'UNKNOWN',
  );
  const id = taskId === undefined || taskId === null ? '' : String(taskId);
  if (!id) return known.slice();
  return known.filter((e) => {
    const f = e.fields || {};
    if (f.id === id || f.item === id) return true;
    return (e.kind === 'FACT' || e.kind === 'FAIL') && !f.item && !f.id;
  });
}
