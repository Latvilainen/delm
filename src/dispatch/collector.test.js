import { describe, it, expect } from 'vitest';

import {
  collectSession,
  collectStructuredReport,
  collectStructuredReports,
  parseReport,
  parseEvents,
  SUBMIT_REPORT_TOOL,
} from './collector.js';

const USAGE = {
  input: 137,
  output: 5,
  cacheRead: 6528,
  cacheWrite: 0,
  totalTokens: 6670,
  cost: { input: 0.000137, output: 0.00001, cacheRead: 0.0006528, cacheWrite: 0, total: 0.0007998 },
  cacheWrite1h: 0,
  reasoning: 0,
};

function assistantMessageEnd({ text = '', parts, stopReason = 'stop', errorMessage, usage = USAGE } = {}) {
  const content = parts || [
    { type: 'thinking', thinking: 'internal' },
    { type: 'text', text },
  ];
  const message = {
    role: 'assistant',
    content,
    api: 'anthropic-messages',
    provider: 'probe',
    model: 'm',
    usage,
    stopReason,
    timestamp: 1797245388388,
  };
  if (errorMessage !== undefined) message.errorMessage = errorMessage;
  return { type: 'message_end', message };
}

function jsonl(...lines) {
  return lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n');
}

describe('PI-WORKER-DISPATCH-V1 — collector event parsing', () => {
  it('parses a successful JSON-mode stream: last assistant message_end text/stopReason/usage', () => {
    const stdout = jsonl(
      { type: 'session', version: 3, id: 's1' },
      { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'prompt' }] } },
      { type: 'message_start' },
      { type: 'message_update', delta: 'he' },
      assistantMessageEnd({ text: 'hello world' }),
      { type: 'turn_end' },
      { type: 'agent_end', messages: [] },
      { type: 'agent_settled', aborted: false },
    );
    const s = collectSession(stdout);
    expect(s.finalText).toBe('hello world');
    expect(s.stopReason).toBe('stop');
    expect(s.errorMessage).toBeNull();
    expect(s.usage).toEqual(USAGE);
    expect(s.malformedLines).toBe(0);
    expect(s.retries.count).toBe(0);
    expect(s.settled).toEqual({ seen: true, aborted: false });
    expect(s.aborted).toBe(false);
    expect(s.turnEnds).toBe(1);
    expect(s.report).toBeNull();
    expect(s.reportRoute).toBeNull();
    expect(s.structuredReports).toEqual([]);
    expect(s.events.length).toBe(8);
  });

  it('collects an error stream with auto_retry sequence and agent_settled', () => {
    const zeroUsage = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const stdout = jsonl(
      { type: 'session', version: 3 },
      assistantMessageEnd({ stopReason: 'error', errorMessage: 'Connection error.', usage: zeroUsage }),
      { type: 'auto_retry_start', attempt: 1, delayMs: 2000 },
      { type: 'auto_retry_start', attempt: 2, delayMs: 4000 },
      { type: 'auto_retry_start', attempt: 3, delayMs: 8000 },
      { type: 'auto_retry_end', success: false, attempt: 3, finalError: 'Connection error.' },
      assistantMessageEnd({ stopReason: 'error', errorMessage: 'Connection error.', usage: zeroUsage }),
      { type: 'agent_end', messages: [] },
      { type: 'agent_settled', aborted: false },
    );
    const s = collectSession(stdout);
    expect(s.stopReason).toBe('error');
    expect(s.errorMessage).toBe('Connection error.');
    expect(s.usage.totalTokens).toBe(0);
    expect(s.retries.count).toBe(3);
    expect(s.retries.starts.map((r) => r.delayMs)).toEqual([2000, 4000, 8000]);
    expect(s.retries.starts[0].attempt).toBe(1);
    expect(s.retries.ends).toHaveLength(1);
    expect(s.retries.success).toBe(false);
    expect(s.retries.finalError).toBe('Connection error.');
    expect(s.settled).toEqual({ seen: true, aborted: false });
    expect(s.aborted).toBe(false);
    expect(s.report).toBeNull();
  });

  it('tracks auto_retry_end success=true', () => {
    const stdout = jsonl(
      { type: 'auto_retry_start', attempt: 1, delayMs: 2000 },
      { type: 'auto_retry_end', success: true, attempt: 1 },
      assistantMessageEnd({ text: 'recovered' }),
    );
    const s = collectSession(stdout);
    expect(s.retries.count).toBe(1);
    expect(s.retries.success).toBe(true);
    expect(s.retries.finalError).toBeNull();
    expect(s.finalText).toBe('recovered');
  });

  it('extracts submit_report structuredContent from tool_execution_end (route a)', () => {
    const structuredContent = { accepted: true, verdictPath: '/tmp/v/verdict-1.json', status: 'done' };
    const stdout = jsonl(
      { type: 'session', version: 3 },
      assistantMessageEnd({ text: '', stopReason: 'toolUse' }),
      {
        type: 'tool_execution_end',
        toolCallId: 'call_1',
        toolName: SUBMIT_REPORT_TOOL,
        result: {
          content: [{ type: 'text', text: 'Report accepted (done). Verdict saved.' }],
          details: { accepted: true, verdictPath: '/tmp/v/verdict-1.json', status: 'done' },
          structuredContent,
          terminate: true,
        },
        isError: false,
      },
      { type: 'turn_end' },
      { type: 'agent_settled', aborted: false },
    );
    const s = collectSession(stdout);
    expect(s.structuredReports).toEqual([structuredContent]);
    expect(s.report).toEqual(structuredContent);
    expect(s.reportRoute).toBe('structured');
    expect(s.reportError).toBeNull();
    expect(s.stopReason).toBe('toolUse');
    expect(collectStructuredReport(s.events)).toEqual(structuredContent);
  });

  it('ignores non-submit_report tools and non-object structuredContent; last submit_report wins', () => {
    const first = { accepted: true, status: 'done', n: 1 };
    const second = { accepted: true, status: 'failed', n: 2 };
    const events = [
      { type: 'tool_execution_end', toolName: 'board_append', result: { structuredContent: { appended: true, bytes: 5 } } },
      { type: 'tool_execution_end', toolName: 'submit_report', result: { structuredContent: 'not-an-object' } },
      { type: 'tool_execution_end', toolName: 'submit_report', result: {} },
      { type: 'tool_execution_end', toolName: 'submit_report', result: { structuredContent: first } },
      { type: 'tool_execution_end', toolName: 'submit_report', result: { structuredContent: second } },
      { type: 'tool_execution_end', toolName: 'submit_report', result: { structuredContent: [1, 2, 3] } },
    ];
    expect(collectStructuredReports(events)).toEqual([first, second]);
    expect(collectStructuredReport(events)).toEqual(second);
    expect(collectStructuredReport([])).toBeNull();
  });

  it('parses JSON-mode final text strictly as the report (route b)', () => {
    const report = { status: 'done', summary: 'raw data', files: [] };
    const stdout = jsonl(assistantMessageEnd({ text: JSON.stringify(report) }), {
      type: 'agent_settled',
      aborted: false,
    });
    const s = collectSession(stdout);
    expect(s.report).toEqual(report);
    expect(s.reportRoute).toBe('text');
    expect(s.reportError).toBeNull();
    expect(s.textReport.ok).toBe(true);
  });

  it('joins multiple text parts and ignores thinking parts', () => {
    const stdout = jsonl(
      assistantMessageEnd({
        parts: [
          { type: 'thinking', thinking: 'plan' },
          { type: 'text', text: '{"status":' },
          { type: 'toolCall', id: 'x', name: 'y', arguments: {} },
          { type: 'text', text: '"done"}' },
        ],
      }),
    );
    const s = collectSession(stdout);
    expect(s.finalText).toBe('{"status":\n"done"}');
    expect(s.report).toEqual({ status: 'done' });
  });

  it('does not accept fenced or decorated JSON as a report', () => {
    const stdout = jsonl(assistantMessageEnd({ text: '```json\n{"status":"done"}\n```' }));
    const s = collectSession(stdout);
    expect(s.report).toBeNull();
    expect(s.reportRoute).toBeNull();
    expect(typeof s.reportError).toBe('string');
    expect(s.textReport.ok).toBe(false);
  });

  it('tolerates malformed lines: counts them, never crashes', () => {
    const stdout = [
      'not json at all',
      JSON.stringify({ type: 'session' }),
      '',
      '   ',
      '[1,2,3]',
      '42',
      '{"broken":',
      JSON.stringify(assistantMessageEnd({ text: 'ok' })),
      '',
    ].join('\n');
    const s = collectSession(stdout);
    expect(s.malformedLines).toBe(4);
    expect(s.events).toHaveLength(2);
    expect(s.finalText).toBe('ok');
    expect(s.stopReason).toBe('stop');
  });

  it('multiple assistant message_ends: the LAST one wins; non-assistant message_ends ignored', () => {
    const stdout = jsonl(
      assistantMessageEnd({ text: 'first', stopReason: 'error', errorMessage: 'Connection error.' }),
      { type: 'message_end', message: { role: 'toolResult', toolName: 'board_append', content: [{ type: 'text', text: 'x' }] } },
      assistantMessageEnd({ text: 'second', stopReason: 'stop' }),
      assistantMessageEnd({ text: 'last', stopReason: 'stop', usage: { input: 1, output: 2, totalTokens: 3, cost: { total: 0.01 } } }),
    );
    const s = collectSession(stdout);
    expect(s.finalText).toBe('last');
    expect(s.stopReason).toBe('stop');
    expect(s.errorMessage).toBeNull();
    expect(s.usage.totalTokens).toBe(3);
    expect(s.usage.cost.total).toBe(0.01);
  });

  it('empty stream yields nulls and zero counts', () => {
    for (const input of ['', undefined, null, '\n\n  \n']) {
      const s = collectSession(input);
      expect(s.events).toEqual([]);
      expect(s.finalText).toBe('');
      expect(s.stopReason).toBeNull();
      expect(s.errorMessage).toBeNull();
      expect(s.usage).toBeNull();
      expect(s.retries.count).toBe(0);
      expect(s.malformedLines).toBe(0);
      expect(s.settled).toEqual({ seen: false, aborted: false });
      expect(s.aborted).toBe(false);
      expect(s.structuredReports).toEqual([]);
      expect(s.report).toBeNull();
      expect(s.reportRoute).toBeNull();
      expect(s.turnEnds).toBe(0);
    }
  });

  it('agent_settled aborted=true and stopReason=aborted both flag aborted', () => {
    const a = collectSession(jsonl({ type: 'agent_settled', aborted: true }));
    expect(a.settled).toEqual({ seen: true, aborted: true });
    expect(a.aborted).toBe(true);

    const b = collectSession(jsonl(assistantMessageEnd({ stopReason: 'aborted' })));
    expect(b.stopReason).toBe('aborted');
    expect(b.aborted).toBe(true);
  });

  it('parseEvents returns events + malformed count for non-object JSON values', () => {
    const { events, malformedLines } = parseEvents('{"type":"a"}\nnull\n"str"\n{"type":"b"}');
    expect(events.map((e) => e.type)).toEqual(['a', 'b']);
    expect(malformedLines).toBe(2);
  });
});

describe('PI-WORKER-DISPATCH-V1 — parseReport strictness', () => {
  it('parses a strict JSON object', () => {
    expect(parseReport('{"status":"done","summary":"x"}')).toEqual({
      ok: true,
      value: { status: 'done', summary: 'x' },
      error: null,
    });
  });

  it('refuses code fences, trailing garbage, non-strings and empty text', () => {
    for (const bad of [
      '```json\n{"status":"done"}\n```',
      '{"status":"done"} trailing',
      'Here is the report: {"status":"done"}',
      '',
      '   ',
      null,
      undefined,
      { status: 'done' },
    ]) {
      const res = parseReport(bad);
      expect(res.ok).toBe(false);
      expect(res.value).toBeNull();
      expect(typeof res.error).toBe('string');
    }
  });

  it('accepts any strict JSON value', () => {
    expect(parseReport(' [1,2] ').ok).toBe(true);
    expect(parseReport('"done"')).toEqual({ ok: true, value: 'done', error: null });
  });
});
