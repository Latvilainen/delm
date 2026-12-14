import { describe, it, expect, vi } from 'vitest';

import { collectSession } from './collector.js';
import { classifyDispatch, withRetries, isRetryableError, DISPATCH_STATUS } from './failure.js';

function jsonl(...lines) {
  return lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n');
}

function endMessage({ stopReason = 'stop', text = '', errorMessage, usage } = {}) {
  const message = {
    role: 'assistant',
    content: [{ type: 'text', text }],
    usage: usage || { input: 0, output: 100, totalTokens: 100, cost: { total: 0.001 } },
  };
  if (stopReason !== null) message.stopReason = stopReason;
  if (errorMessage !== undefined) message.errorMessage = errorMessage;
  return { type: 'message_end', message };
}

function okSession(overrides = {}) {
  return {
    stopReason: 'stop',
    errorMessage: null,
    report: { status: 'done', summary: 'raw data' },
    settled: { seen: true, aborted: false },
    aborted: false,
    retries: { count: 0, starts: [], ends: [], success: null, finalError: null },
    finalText: '{"status":"done","summary":"raw data"}',
    ...overrides,
  };
}

function errorStream(errorMessage = 'Connection error.') {
  return collectSession(
    jsonl(
      { type: 'session', version: 3 },
      endMessage({ stopReason: 'error', errorMessage }),
      { type: 'agent_settled', aborted: false },
    ),
  );
}

describe('PI-WORKER-DISPATCH-V1 — classifyDispatch status paths', () => {
  it('ok requires stopReason === "stop" AND a valid report', () => {
    const res = classifyDispatch(okSession(), { exitCode: 0, timedOut: false });
    expect(res.status).toBe('ok');
    expect(res.retryable).toBe(false);
    expect(typeof res.evidence).toBe('string');
    expect(res.evidence).toContain('stop');
  });

  it('exit 0 + stopReason=error is NOT ok (JSON-mode exit-0-on-error trap)', () => {
    const session = errorStream('Connection error.');
    const res = classifyDispatch(session, { exitCode: 0, timedOut: false });
    expect(res.status).toBe('failed');
    expect(res.evidence).toBe('Connection error.');
    expect(res.retryable).toBe(true); // connection class
  });

  it('exit 1 print-mode error (no event stream) -> failed', () => {
    const printModeSession = collectSession(''); // print mode writes final text, errors to stderr
    const res = classifyDispatch(printModeSession, { exitCode: 1, timedOut: false });
    expect(res.status).toBe('failed');
    expect(res.retryable).toBe(false);
  });

  it('timedOut -> timeout, retryable, even if a stop+report exists', () => {
    const res = classifyDispatch(okSession(), { exitCode: null, timedOut: true });
    expect(res.status).toBe('timeout');
    expect(res.retryable).toBe(true);
  });

  it('stopReason=aborted -> killed', () => {
    const res = classifyDispatch({ stopReason: 'aborted', settled: { seen: true, aborted: false }, report: null });
    expect(res.status).toBe('killed');
    expect(res.retryable).toBe(false);
    expect(res.evidence).toBe('stopReason=aborted');
  });

  it('settled.aborted=true -> killed', () => {
    const a = classifyDispatch({ stopReason: 'stop', settled: { seen: true, aborted: true }, report: { ok: true } });
    expect(a.status).toBe('killed');
    expect(a.retryable).toBe(false);
    expect(a.evidence).toContain('aborted');

    const b = classifyDispatch({ stopReason: null, settled: { seen: true, aborted: true }, report: null });
    expect(b.status).toBe('killed');

    const c = classifyDispatch({ stopReason: 'stop', aborted: true, report: { ok: true } });
    expect(c.status).toBe('killed');
  });

  it('missing assistant message_end / missing stopReason -> failed (no-report)', () => {
    const empty = collectSession('');
    const res = classifyDispatch(empty, { exitCode: 0 });
    expect(res.status).toBe('failed');
    expect(res.retryable).toBe(false);

    const noStop = collectSession(jsonl(endMessage({ stopReason: null })));
    expect(noStop.stopReason).toBeNull();
    expect(classifyDispatch(noStop, { exitCode: 0 }).status).toBe('failed');

    const noReportField = classifyDispatch({ stopReason: null, report: { ok: true } });
    expect(noReportField.status).toBe('failed');
  });

  it('requireReport && !report -> failed; requireReport false -> ok', () => {
    const noReport = okSession({ report: null });
    const res = classifyDispatch(noReport, { exitCode: 0 });
    expect(res.status).toBe('failed');
    expect(res.evidence).toContain('report');

    const res2 = classifyDispatch(noReport, { exitCode: 0, requireReport: false });
    expect(res2.status).toBe('ok');
    expect(res2.retryable).toBe(false);

    expect(classifyDispatch(okSession({ report: undefined }), { exitCode: 0 }).status).toBe('failed');
  });

  it('non-terminal stopReason (toolUse without route-B evidence / length) -> failed', () => {
    expect(classifyDispatch(okSession({ stopReason: 'length' }), { exitCode: 0 }).status).toBe('failed');

    const toolUseNoReport = collectSession(
      jsonl(endMessage({ stopReason: 'toolUse', text: '' }), { type: 'agent_settled', aborted: false }),
    );
    const res = classifyDispatch(toolUseNoReport, { exitCode: 0 });
    expect(res.status).toBe('failed');
    expect(res.reason).toBe('unexpected_stop_reason');
  });

  it('non-zero exitCode fails even with stop + report', () => {
    const res = classifyDispatch(okSession(), { exitCode: 2 });
    expect(res.status).toBe('failed');
    expect(res.evidence).toBe('exitCode=2');
  });

  it('structured report route A with stopReason=stop classifies ok', () => {
    const session = collectSession(
      jsonl(
        endMessage({ stopReason: 'stop', text: '' }),
        {
          type: 'tool_execution_end',
          toolName: 'submit_report',
          result: { structuredContent: { accepted: true, status: 'done' }, terminate: true },
        },
        { type: 'agent_settled', aborted: false },
      ),
    );
    const res = classifyDispatch(session, { exitCode: 0 });
    expect(res.status).toBe('ok');
  });

  it('JSON text report route B (stop) classifies ok', () => {
    const report = { status: 'done', summary: 'raw' };
    const session = collectSession(
      jsonl(endMessage({ stopReason: 'stop', text: JSON.stringify(report) }), {
        type: 'agent_settled',
        aborted: false,
      }),
    );
    const res = classifyDispatch(session, { exitCode: 0 });
    expect(res.status).toBe('ok');
    expect(res.retryable).toBe(false);
  });
});

describe('PI-WORKER-DISPATCH-V1 — Route-B contract renegotiated (submit_report terminate:true)', () => {
  const STRUCTURED = { accepted: true, verdictPath: '/tmp/v/verdict-1.json', status: 'done' };

  function routeBSession({
    stopReason = 'toolUse',
    terminate = true,
    structuredContent = STRUCTURED,
    settledAborted = false,
    includeSettled = true,
    extraStructured = null,
  } = {}) {
    const result = { content: [{ type: 'text', text: 'Report accepted (done). Verdict saved.' }], terminate };
    if (structuredContent !== null) result.structuredContent = structuredContent;
    const lines = [
      endMessage({ stopReason, text: '' }),
      { type: 'tool_execution_end', toolCallId: 'call_1', toolName: 'submit_report', result, isError: false },
      { type: 'message_end', message: { role: 'toolResult', toolName: 'submit_report', content: [{ type: 'text', text: 'Report accepted' }] } },
      { type: 'turn_end' },
      { type: 'agent_end', messages: [] },
    ];
    if (extraStructured) {
      lines.push({
        type: 'tool_execution_end',
        toolCallId: 'call_2',
        toolName: 'submit_report',
        result: { structuredContent: extraStructured.report, terminate: extraStructured.terminate },
        isError: false,
      });
    }
    if (includeSettled) lines.push({ type: 'agent_settled', aborted: settledAborted });
    return collectSession(jsonl(...lines));
  }

  it('accepts the probe cap2_tool shape: toolUse terminal + terminating structured report + agent_settled aborted=false -> ok', () => {
    const session = routeBSession();
    expect(session.stopReason).toBe('toolUse');
    expect(session.report).toEqual(STRUCTURED);
    expect(session.reportRoute).toBe('structured');
    expect(session.reportTerminate).toBe(true);
    expect(session.settled).toEqual({ seen: true, aborted: false });

    const res = classifyDispatch(session, { exitCode: 0, timedOut: false });
    expect(res.status).toBe('ok');
    expect(res.retryable).toBe(false);
    expect(res.reason).toBe('ok');
    expect(res.evidence).toContain('toolUse');
    expect(res.evidence).toContain('submit_report');
    expect(res.evidence).toContain('terminate');
    expect(res.evidence).toContain('aborted=false');
  });

  it('requires agent_settled aborted=false: missing settled -> failed, aborted=true -> killed', () => {
    const noSettled = routeBSession({ includeSettled: false });
    expect(noSettled.settled.seen).toBe(false);
    expect(noSettled.reportTerminate).toBe(true);
    expect(classifyDispatch(noSettled, { exitCode: 0 }).status).toBe('failed');
    expect(classifyDispatch(noSettled, { exitCode: 0 }).reason).toBe('unexpected_stop_reason');

    const aborted = routeBSession({ settledAborted: true });
    expect(classifyDispatch(aborted, { exitCode: 0 }).status).toBe('killed');
    expect(classifyDispatch(aborted, { exitCode: 0 }).retryable).toBe(false);
  });

  it('requires a terminating structured submit_report report', () => {
    const notTerminate = routeBSession({ terminate: false });
    expect(notTerminate.reportTerminate).toBe(false);
    expect(classifyDispatch(notTerminate, { exitCode: 0 }).status).toBe('failed');

    const noStructured = routeBSession({ structuredContent: null });
    expect(noStructured.report).toBeNull();
    expect(noStructured.reportRoute).toBeNull();
    expect(noStructured.reportTerminate).toBe(false);
    expect(classifyDispatch(noStructured, { exitCode: 0 }).status).toBe('failed');

    // last submit_report wins: a later non-terminating report disables route-B.
    const laterWithoutTerminate = routeBSession({
      extraStructured: { report: { accepted: false, status: 'failed' }, terminate: false },
    });
    expect(laterWithoutTerminate.reportRoute).toBe('structured');
    expect(laterWithoutTerminate.reportTerminate).toBe(false);
    expect(classifyDispatch(laterWithoutTerminate, { exitCode: 0 }).status).toBe('failed');
  });

  it('does not bypass exitCode or stopReason checks', () => {
    const session = routeBSession();
    const nonzero = classifyDispatch(session, { exitCode: 2 });
    expect(nonzero.status).toBe('failed');
    expect(nonzero.evidence).toBe('exitCode=2');

    const truncated = routeBSession({ stopReason: 'length' });
    expect(truncated.reportTerminate).toBe(true);
    const res = classifyDispatch(truncated, { exitCode: 0 });
    expect(res.status).toBe('failed');
    expect(res.reason).toBe('unexpected_stop_reason');
  });

  it('falls back to raw events when reportTerminate is absent', () => {
    const session = routeBSession();
    const raw = { ...session };
    delete raw.reportTerminate;
    expect(classifyDispatch(raw, { exitCode: 0 }).status).toBe('ok');

    const rawWithoutTerminate = raw.events.map((ev) =>
      ev && ev.type === 'tool_execution_end' && ev.toolName === 'submit_report'
        ? { ...ev, result: { ...ev.result, terminate: false } }
        : ev,
    );
    expect(classifyDispatch({ ...raw, events: rawWithoutTerminate }, { exitCode: 0 }).status).toBe('failed');
  });

  it('collector marks reportTerminate false for non-route-B streams; stop contract is unchanged', () => {
    const stopText = collectSession(
      jsonl(endMessage({ stopReason: 'stop', text: '{"status":"done"}' }), { type: 'agent_settled', aborted: false }),
    );
    expect(stopText.reportTerminate).toBe(false);
    expect(classifyDispatch(stopText, { exitCode: 0 }).status).toBe('ok');

    const stopStructured = collectSession(
      jsonl(
        endMessage({ stopReason: 'stop', text: '' }),
        { type: 'tool_execution_end', toolName: 'submit_report', result: { structuredContent: STRUCTURED, terminate: true } },
        { type: 'agent_settled', aborted: false },
      ),
    );
    expect(stopStructured.reportTerminate).toBe(true);
    expect(classifyDispatch(stopStructured, { exitCode: 0 }).status).toBe('ok');
  });
});

describe('PI-WORKER-DISPATCH-V1 — retryable provider classes', () => {
  it('classifies 429 / 402 / connection classes as retryable from errorMessage', () => {
    for (const msg of [
      'Connection error.',
      'API Error: Request rejected (429)',
      'provider returned HTTP 402',
      'ECONNRESET while streaming',
      'socket hang up',
      'rate limit exceeded',
      'temporarily unavailable',
      'Connection timed out',
    ]) {
      const res = classifyDispatch(errorStream(msg), { exitCode: 0 });
      expect(res.status).toBe('failed');
      expect(res.evidence).toBe(msg);
      expect(res.retryable).toBe(true);
    }
    expect(isRetryableError('Connection error.')).toBe(true);
    expect(isRetryableError('')).toBe(false);
    expect(isRetryableError(null)).toBe(false);
  });

  it('non-transient provider errors are not retryable', () => {
    for (const msg of ['Invalid API key.', 'model not found', 'context length exceeded']) {
      const res = classifyDispatch(errorStream(msg), { exitCode: 0 });
      expect(res.status).toBe('failed');
      expect(res.retryable).toBe(false);
    }
  });

  it('does NOT scan assistant prose text for error signatures (only errorMessage)', () => {
    const session = {
      stopReason: 'error',
      errorMessage: 'Invalid API key.',
      finalText: 'Lesson: a 429 or insufficient balance in lesson text must never trigger classification.',
      report: null,
    };
    const res = classifyDispatch(session, { exitCode: 0 });
    expect(res.status).toBe('failed');
    expect(res.evidence).toBe('Invalid API key.');
    expect(res.retryable).toBe(false);
  });

  it('falls back to auto_retry_end.finalError as evidence when errorMessage is absent', () => {
    const session = {
      stopReason: 'error',
      errorMessage: null,
      retries: { count: 1, success: false, finalError: 'Connection error.' },
      report: null,
    };
    const res = classifyDispatch(session, { exitCode: 0 });
    expect(res.evidence).toBe('Connection error.');
    expect(res.retryable).toBe(true);
  });
});

describe('PI-WORKER-DISPATCH-V1 — withRetries', () => {
  it('retries retryable failures up to maxRetries with injected sleep', async () => {
    const attemptsSeen = [];
    const sleep = vi.fn(async () => {});
    let call = 0;
    const result = await withRetries(
      async (attempt, attempts) => {
        attemptsSeen.push([attempt, attempts]);
        call += 1;
        if (call < 3) return { status: 'failed', evidence: 'Connection error.', retryable: true };
        return { status: 'ok', evidence: 'stop + report', retryable: false };
      },
      { maxRetries: 2, delayMs: 25, sleep },
    );
    expect(result.status).toBe('ok');
    expect(call).toBe(3);
    expect(attemptsSeen).toEqual([[0, 1], [1, 2], [2, 3]]);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(25);
  });

  it('stops at maxRetries (bounded) and returns the last failure', async () => {
    const sleep = vi.fn(async () => {});
    let call = 0;
    const result = await withRetries(
      async () => {
        call += 1;
        return { status: 'failed', evidence: 'Connection error.', retryable: true };
      },
      { maxRetries: 1, delayMs: 10, sleep },
    );
    expect(call).toBe(2);
    expect(result.status).toBe('failed');
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('does not retry non-retryable outcomes and does not sleep', async () => {
    const sleep = vi.fn(async () => {});
    let call = 0;
    const result = await withRetries(
      async () => {
        call += 1;
        return { status: 'failed', evidence: 'Invalid API key.', retryable: false };
      },
      { maxRetries: 3, delayMs: 10, sleep },
    );
    expect(call).toBe(1);
    expect(result.status).toBe('failed');
    expect(sleep).not.toHaveBeenCalled();
  });

  it('default maxRetries is 1; maxRetries 0 means one attempt', async () => {
    let call = 0;
    await withRetries(async () => {
      call += 1;
      return { retryable: true };
    });
    expect(call).toBe(2);

    call = 0;
    await withRetries(
      async () => {
        call += 1;
        return { retryable: true };
      },
      { maxRetries: 0 },
    );
    expect(call).toBe(1);
  });

  it('default delayMs is 0 -> no sleep call', async () => {
    const sleep = vi.fn(async () => {});
    let call = 0;
    await withRetries(
      async () => {
        call += 1;
        return { retryable: call < 2 };
      },
      { maxRetries: 1, sleep },
    );
    expect(call).toBe(2);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('propagates thrown errors unchanged', async () => {
    const boom = new Error('boom');
    await expect(
      withRetries(async () => {
        throw boom;
      }, { maxRetries: 2 }),
    ).rejects.toBe(boom);
  });

  it('works over collectSession + classifyDispatch (timeout -> ok)', async () => {
    const ok = collectSession(
      jsonl(endMessage({ stopReason: 'stop', text: '{"status":"done"}' }), { type: 'agent_settled', aborted: false }),
    );
    let call = 0;
    const sleep = vi.fn(async () => {});
    const final = await withRetries(
      async () => {
        call += 1;
        if (call === 1) {
          return classifyDispatch(ok, { exitCode: null, timedOut: true });
        }
        return classifyDispatch(ok, { exitCode: 0, timedOut: false });
      },
      { maxRetries: 1, delayMs: 5, sleep },
    );
    expect(call).toBe(2);
    expect(final.status).toBe(DISPATCH_STATUS.OK);
    expect(sleep).toHaveBeenCalledWith(5);
  });
});
