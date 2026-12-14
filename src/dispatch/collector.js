// PI-WORKER-DISPATCH-V1 — structured verdict/result collector from pi's
// JSON-mode event stream.
//
// pi facts encoded here (probe memo 2026-12-14, pinned pi 1.3.0):
//   - `pi --mode json -p '<prompt>'` writes one JSON object per line on
//     stdout (JSONL). Event types seen live: session, agent_start, turn_start,
//     message_start, message_update, message_end, tool_execution_start,
//     tool_execution_update, tool_execution_end, turn_end, agent_end,
//     agent_settled, auto_retry_start / auto_retry_end.
//   - Assistant `message_end` carries
//       message = { role:'assistant', content:[{type:'thinking'}, {type:'text', text}, ...],
//                   usage:{input, output, cacheRead, cacheWrite, totalTokens,
//                          cost:{input, output, cacheRead, cacheWrite, total}, ...},
//                   stopReason, errorMessage?, ... }
//     `stopReason` is 'stop' on success; on provider/billing/connection
//     failure `stopReason: 'error'` + `errorMessage` (e.g. 'Connection error.')
//     with zero usage, preceded by auto_retry_start ×3 (2/4/8 s) and
//     auto_retry_end {success:false, attempt:3, finalError}.
//   - `agent_settled` ({aborted}) is the post-retry TERMINAL event — NOT
//     agent_end. `agent_settled.aborted` flags an abort.
//   - Structured report routes (probe CAP2):
//       (a) `tool_execution_end` for toolName `submit_report` carries
//           `result.structuredContent` (an object) — that IS the report;
//           `result.terminate: true` ends the run. Route-B (terminate:true)
//           contract (renegotiated 2026-12-14): because terminate ends the
//           run right after the tool result, the only assistant
//           `message_end` carries `stopReason: 'toolUse'`, followed by
//           `agent_settled {aborted:false}` — that is an OK dispatch. The
//           collector exposes the termination evidence (`reportTerminate`)
//           and classifyDispatch accepts it.
//       (b) JSON-mode text: the last assistant `message_end` text parsed with
//           strict JSON.parse (`parseReport`) — no fence stripping, no magic.
//   - JSON mode exits 0 even when the assistant response has stopReason:error,
//     so the collected events — never the exit code — decide success.
//
// `collectSession(stdout)` returns:
//   { events, finalText, stopReason, errorMessage, usage, retries, settled,
//     aborted, structuredReports, malformedLines, report, reportRoute,
//     reportTerminate, reportError, textReport, turnEnds }
// - `finalText`  — text parts of the LAST assistant message_end, joined by '\n'.
// - `stopReason` — last assistant message_end.stopReason (null if none).
// - `usage`      — raw usage object of the last assistant message_end (null).
// - `retries`    — { count, starts:[{attempt, delayMs, errorMessage}],
//                    ends:[{attempt, success, finalError}], success, finalError }.
// - `settled`    — { seen, aborted } from the last agent_settled event.
// - `aborted`    — settled.aborted OR stopReason === 'aborted'.
// - `structuredReports` — structuredContent objects from submit_report
//                    tool_execution_end events, in order (last wins for report).
// - `report`     — chosen report: last structured report, else the parsed text
//                  JSON when strict parse succeeds, else null.
// - `reportRoute`— 'structured' | 'text' | null.
// - `reportTerminate` — true iff the chosen structured report came from a
//                  submit_report `tool_execution_end` whose `result.terminate`
//                  is `true` (route-B terminal evidence); false otherwise.
// - `reportError`— strict-parse error when no structured report and text did
//                  not parse, else null.
// - `malformedLines` — count of stdout lines that were not JSON objects
//                  (tolerated, never a crash).
// - `turnEnds`   — count of turn_end events.

export const SUBMIT_REPORT_TOOL = 'submit_report';

export function parseEvents(stdout) {
  const events = [];
  let malformedLines = 0;
  if (stdout === null || stdout === undefined) return { events, malformedLines };
  const text = typeof stdout === 'string' ? stdout : String(stdout);
  if (text.length === 0) return { events, malformedLines };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformedLines += 1;
      continue;
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      events.push(parsed);
    } else {
      malformedLines += 1;
    }
  }
  return { events, malformedLines };
}

function findLastAssistantMessageEnd(events) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev && ev.type === 'message_end' && ev.message && ev.message.role === 'assistant') {
      return ev.message;
    }
  }
  return null;
}

function extractText(message) {
  if (!message || !Array.isArray(message.content)) return '';
  const parts = [];
  for (const part of message.content) {
    if (part && part.type === 'text' && typeof part.text === 'string') parts.push(part.text);
  }
  return parts.join('\n');
}

export function collectRetries(events) {
  const starts = [];
  const ends = [];
  if (!Array.isArray(events)) {
    return { count: 0, starts, ends, success: null, finalError: null };
  }
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'auto_retry_start') {
      starts.push({
        attempt: typeof ev.attempt === 'number' ? ev.attempt : null,
        delayMs: typeof ev.delayMs === 'number' ? ev.delayMs : null,
        errorMessage: typeof ev.errorMessage === 'string' ? ev.errorMessage : null,
      });
    } else if (ev.type === 'auto_retry_end') {
      ends.push({
        attempt: typeof ev.attempt === 'number' ? ev.attempt : null,
        success: ev.success === true,
        finalError: typeof ev.finalError === 'string' ? ev.finalError : null,
      });
    }
  }
  const lastEnd = ends.length > 0 ? ends[ends.length - 1] : null;
  return {
    count: starts.length,
    starts,
    ends,
    success: lastEnd ? lastEnd.success : null,
    finalError: lastEnd ? lastEnd.finalError : null,
  };
}

export function collectSettled(events) {
  let seen = false;
  let aborted = false;
  if (Array.isArray(events)) {
    for (const ev of events) {
      if (ev && ev.type === 'agent_settled') {
        seen = true;
        aborted = ev.aborted === true;
      }
    }
  }
  return { seen, aborted };
}

function collectStructuredReportEntries(events) {
  const list = [];
  if (!Array.isArray(events)) return list;
  for (const ev of events) {
    if (!ev || ev.type !== 'tool_execution_end') continue;
    if (ev.toolName !== SUBMIT_REPORT_TOOL) continue;
    const result = ev.result && typeof ev.result === 'object' ? ev.result : null;
    const sc = result ? result.structuredContent : null;
    if (sc && typeof sc === 'object' && !Array.isArray(sc)) {
      list.push({ report: sc, terminate: result.terminate === true });
    }
  }
  return list;
}

export function collectStructuredReports(events) {
  return collectStructuredReportEntries(events).map((entry) => entry.report);
}

export function collectStructuredReport(events) {
  const list = collectStructuredReports(events);
  return list.length > 0 ? list[list.length - 1] : null;
}

// Strict report parse: JSON.parse only — no code-fence stripping, no
// prefix/suffix scavenging. `{ ok, value, error }`.
export function parseReport(text) {
  if (typeof text !== 'string') {
    return { ok: false, value: null, error: 'report text is not a string' };
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return { ok: false, value: null, error: 'empty report text' };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed), error: null };
  } catch (err) {
    return { ok: false, value: null, error: err && err.message ? err.message : String(err) };
  }
}

export function collectSession(stdout) {
  const { events, malformedLines } = parseEvents(stdout);
  const lastAssistant = findLastAssistantMessageEnd(events);
  const finalText = lastAssistant ? extractText(lastAssistant) : '';
  const stopReason =
    lastAssistant && typeof lastAssistant.stopReason === 'string' && lastAssistant.stopReason.length > 0
      ? lastAssistant.stopReason
      : null;
  const errorMessage =
    lastAssistant && typeof lastAssistant.errorMessage === 'string' && lastAssistant.errorMessage.length > 0
      ? lastAssistant.errorMessage
      : null;
  const usage = lastAssistant && lastAssistant.usage && typeof lastAssistant.usage === 'object' ? lastAssistant.usage : null;

  const retries = collectRetries(events);
  const settled = collectSettled(events);
  const aborted = settled.aborted || stopReason === 'aborted';

  let turnEnds = 0;
  for (const ev of events) {
    if (ev && ev.type === 'turn_end') turnEnds += 1;
  }

  const structuredEntries = collectStructuredReportEntries(events);
  const structuredReports = structuredEntries.map((entry) => entry.report);
  const textReport = parseReport(finalText);

  let report = null;
  let reportRoute = null;
  let reportTerminate = false;
  let reportError = null;
  if (structuredEntries.length > 0) {
    const chosen = structuredEntries[structuredEntries.length - 1];
    report = chosen.report;
    reportRoute = 'structured';
    reportTerminate = chosen.terminate === true;
  } else if (textReport.ok) {
    report = textReport.value;
    reportRoute = 'text';
  } else {
    reportError = textReport.error;
  }

  return {
    events,
    finalText,
    stopReason,
    errorMessage,
    usage,
    retries,
    settled,
    aborted,
    structuredReports,
    malformedLines,
    report,
    reportRoute,
    reportTerminate,
    reportError,
    textReport,
    turnEnds,
  };
}

export default collectSession;
