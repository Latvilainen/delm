import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  BOARD_ENTRY_KINDS,
  ENTRY_FIELDS,
  FIELD_LIMITS,
  clipField,
  renderEntry,
  parseEntry,
  parseBoard,
  appendEntry,
  appendEntries,
  readBoard,
  listEntriesByItem,
  selectTaskEntries,
} from './board.js';

const dirs = [];

async function tempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'delm-board-test-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('DELM-CORE-CARVE-V1 — board entry forms', () => {
  it('renders every entry kind in the engine line forms', () => {
    expect(BOARD_ENTRY_KINDS).toEqual(['ITEM', 'CLAIM', 'FACT', 'FAIL', 'DONE', 'FLAG', 'ABORT']);

    expect(renderEntry('ITEM', { id: 'w0g0', subject: 'Carve', detail: 'Port the core' })).toBe(
      '[ITEM] id=w0g0 subject=Carve detail=Port the core',
    );
    expect(renderEntry('CLAIM', { item: 'w0g0', agent: 'worker:w0g0' })).toBe(
      '[CLAIM] item=w0g0 agent=worker:w0g0',
    );
    expect(
      renderEntry('FACT', {
        text: 'found the path',
        scope: 'src',
        basis: 'ran tests',
        refs: 'src/board.js',
      }),
    ).toBe('[FACT] text=found the path scope=src basis=ran tests refs=src/board.js');
    expect(
      renderEntry('FAIL', {
        text: 'approach does not hold',
        scope: 'src',
        basis: 'test failed',
        refs: 'src/claims.js',
      }),
    ).toBe('[FAIL] text=approach does not hold scope=src basis=test failed refs=src/claims.js');
    expect(renderEntry('DONE', { item: 'w0g0', summary: 'all done', refs: 'src/board.js, src/claims.js' })).toBe(
      '[DONE] item=w0g0 summary=all done refs=src/board.js, src/claims.js',
    );
    expect(renderEntry('FLAG', { item: 'w0g0', why: 'outside envelope' })).toBe(
      '[FLAG] item=w0g0 why=outside envelope',
    );
    expect(renderEntry('ABORT', { run: 'run-1', reason: 'budget fuse' })).toBe(
      '[ABORT] run=run-1 reason=budget fuse',
    );
  });

  it('round-trips render -> parseEntry for every kind (spaces, refs, optional item)', () => {
    const cases = [
      ['ITEM', { id: 'w0g0', subject: 'goal name with spaces', detail: 'long detail text' }],
      ['CLAIM', { item: 'w0g0', agent: 'worker:w0g0' }],
      ['FACT', { text: 'a finding with spaces', scope: 'src/board.js', basis: 'observed on disk', refs: 'src/a.js, src/b.js' }],
      ['FACT', { item: 'w0g0', text: 'attributed fact', scope: 'src', basis: 'ran', refs: 'src/board.js' }],
      ['FAIL', { text: 'refuted idea', scope: 'src', basis: 'exit 1', refs: 'src/lenses.js' }],
      ['DONE', { item: 'w0g0', summary: 'summary with spaces', refs: 'src/board.js' }],
      ['FLAG', { item: 'w0g0', why: 'needs main session' }],
      ['ABORT', { run: 'r1', reason: 'kill-text' }],
    ];
    for (const [kind, fields] of cases) {
      const line = renderEntry(kind, fields);
      const parsed = parseEntry(line);
      expect(parsed.kind).toBe(kind);
      for (const [key, value] of Object.entries(fields)) {
        expect(parsed.fields[key]).toBe(value);
      }
      expect(parsed.raw).toBe(line);
    }
  });

  it('parses a board with headers, blank lines, and garbled lines without crashing', () => {
    expect(parseEntry('')).toBeNull();
    expect(parseEntry('   ')).toBeNull();
    expect(parseEntry('not a bracketed entry').kind).toBe('UNKNOWN');
    expect(parseEntry('[NOPE] x=1').kind).toBe('UNKNOWN');
    expect(parseEntry('[FACT] text=no other keys').fields).toMatchObject({
      text: 'no other keys',
      scope: '',
      basis: '',
      refs: '',
    });

    const entries = parseBoard(
      [
        '# DeLM run board — demo',
        'Append-only shared context.',
        '',
        '[ITEM] id=w0g0 subject=carve detail=the task',
        'garbled line without a kind tag',
        '[FACT] text=unkeyed garbage',
        '[CLAIM] item=w0g0 agent=worker:a',
      ].join('\n'),
    );
    expect(entries.map((e) => e.kind)).toEqual(['UNKNOWN', 'ITEM', 'UNKNOWN', 'FACT', 'CLAIM']);
    expect(entries.filter((e) => e.kind === 'ITEM')[0].fields.id).toBe('w0g0');
  });

  it('clips FACT/FAIL/DONE fields to the engine prompt limits and stays one line', () => {
    expect(FIELD_LIMITS.FACT).toEqual({ text: 400, scope: 120, basis: 200 });
    expect(FIELD_LIMITS.FAIL).toEqual({ text: 400, scope: 120, basis: 200 });
    expect(FIELD_LIMITS.DONE).toEqual({ summary: 800 });

    const longText = 'x'.repeat(500);
    const rendered = renderEntry('FACT', {
      text: longText,
      scope: 's'.repeat(200),
      basis: 'b'.repeat(300),
      refs: 'src/board.js',
    });
    const parsed = parseEntry(rendered);
    expect(parsed.fields.text).toHaveLength(400);
    expect(parsed.fields.text.endsWith('…')).toBe(true);
    expect(parsed.fields.scope).toHaveLength(120);
    expect(parsed.fields.basis).toHaveLength(200);

    const doneLine = renderEntry('DONE', { item: 'w0g0', summary: 'y'.repeat(900), refs: 'r' });
    expect(parseEntry(doneLine).fields.summary).toHaveLength(800);

    // Newlines collapse, double quotes are neutralized (one line per entry).
    expect(clipField('line one\nline two\t"quoted"')).toBe("line one line two 'quoted'");
    expect(rendered.includes('\n')).toBe(false);
  });

  it('rejects an unknown kind and missing required fields at render time', () => {
    expect(() => renderEntry('NOPE', { text: 'x' })).toThrow(/unknown board entry kind/);
    expect(() => renderEntry('FACT', { scope: 'src' })).toThrow(/requires field "text"/);
    expect(() => renderEntry('DONE', { item: 'w0g0' })).toThrow(/requires field "summary"/);
    expect(() => renderEntry('CLAIM', { agent: 'a' })).toThrow(/requires field "item"/);
    expect(ENTRY_FIELDS.FACT).toContain('text');
  });
});

describe('DELM-CORE-CARVE-V1 — append-only board file ops', () => {
  it('appendEntry / appendEntries only append bytes and readBoard reads them back', async () => {
    const dir = await tempDir();
    const boardPath = path.join(dir, 'nested', 'board.md');

    const first = await appendEntry(boardPath, 'ITEM', { id: 'w0g0', subject: 'carve', detail: 'goal' });
    expect(first.line).toBe('[ITEM] id=w0g0 subject=carve detail=goal');
    expect(first.bytes).toBe(Buffer.byteLength(`${first.line}\n`, 'utf8'));

    await appendEntry(boardPath, 'CLAIM', { item: 'w0g0', agent: 'worker:w0g0' });
    const afterTwo = await readFile(boardPath, 'utf8');
    expect(afterTwo.startsWith(`${first.line}\n`)).toBe(true);

    const many = await appendEntries(boardPath, [
      { kind: 'FACT', fields: { text: 'f1', scope: 's', basis: 'b', refs: 'src/board.js' } },
      ['DONE', { item: 'w0g0', summary: 'done', refs: 'src/board.js' }],
    ]);
    expect(many.lines).toHaveLength(2);
    const afterMany = await readFile(boardPath, 'utf8');
    expect(afterMany.startsWith(afterTwo)).toBe(true);
    expect(afterMany.length).toBeGreaterThan(afterTwo.length);

    const entries = await readBoard(boardPath);
    expect(entries.map((e) => e.kind)).toEqual(['ITEM', 'CLAIM', 'FACT', 'DONE']);
    expect(entries[2].fields.text).toBe('f1');
    expect(entries[3].fields.item).toBe('w0g0');
  });

  it('a pre-existing header is preserved byte-for-byte (append-only, never rewrite)', async () => {
    const dir = await tempDir();
    const boardPath = path.join(dir, 'board.md');
    const header = '# DeLM run board — demo\nAppend-only.\n\n';
    await writeFile(boardPath, header, 'utf8');
    await appendEntry(boardPath, 'ITEM', { id: 't1', subject: 's', detail: 'd' });
    const text = await readFile(boardPath, 'utf8');
    expect(text.startsWith(header)).toBe(true);
    expect(text).toBe(`${header}[ITEM] id=t1 subject=s detail=d\n`);
  });

  it('readBoard returns [] for a missing board file', async () => {
    const dir = await tempDir();
    const entries = await readBoard(path.join(dir, 'does-not-exist.md'));
    expect(entries).toEqual([]);
  });

  it('appendEntries rejects non-array and malformed entries', async () => {
    const dir = await tempDir();
    const boardPath = path.join(dir, 'board.md');
    await expect(appendEntries(boardPath, 'nope')).rejects.toThrow(/expects an array/);
    await expect(appendEntries(boardPath, [42])).rejects.toThrow(/must be \{ kind, fields \}/);
  });
});

describe('DELM-CORE-CARVE-V1 — item filtering', () => {
  const entries = parseBoard(
    [
      renderEntry('ITEM', { id: 'w0g0', subject: 'g0', detail: 'd0' }),
      renderEntry('ITEM', { id: 'w0g1', subject: 'g1', detail: 'd1' }),
      renderEntry('CLAIM', { item: 'w0g0', agent: 'a' }),
      renderEntry('FACT', { text: 'unattributed fact', scope: 's', basis: 'b', refs: 'r' }),
      renderEntry('FACT', { item: 'w0g1', text: 'other fact', scope: 's', basis: 'b', refs: 'r' }),
      renderEntry('DONE', { item: 'w0g0', summary: 'done g0', refs: 'r' }),
    ].join('\n'),
  );

  it('listEntriesByItem matches strict id/item attribution only', () => {
    const g0 = listEntriesByItem(entries, 'w0g0');
    expect(g0.map((e) => e.kind)).toEqual(['ITEM', 'CLAIM', 'DONE']);
    expect(listEntriesByItem(entries, 'nope')).toEqual([]);
    expect(listEntriesByItem(null, 'w0g0')).toEqual([]);
    expect(listEntriesByItem(entries, '')).toEqual([]);
  });

  it('selectTaskEntries adds unattributed FACT/FAIL findings for grounding', () => {
    const g0 = selectTaskEntries(entries, 'w0g0');
    expect(g0.map((e) => e.kind)).toEqual(['ITEM', 'CLAIM', 'FACT', 'DONE']);
    expect(g0.some((e) => e.fields.text === 'other fact')).toBe(false);

    const all = selectTaskEntries(entries, null);
    expect(all).toHaveLength(6);
    expect(selectTaskEntries(null, 'w0g0')).toEqual([]);
  });
});

describe('DELM-CORE-CARVE-V1 — core invariants', () => {
  it('core modules exclude memory-machinery code and perform no network calls', async () => {
    const files = ['./board.js', './claims.js', './lenses.js', './receipts.js'];
    for (const file of files) {
      const src = await readFile(new URL(file, import.meta.url), 'utf8');
      expect(src).not.toMatch(/learn|decay/i);
      expect(src).not.toMatch(/from\s+['"]node:(https?|net|tls|dgram|dns)['"]/);
      expect(src).not.toMatch(/\bfetch\s*\(/);
    }
  });
});
