/**
 * The sanitizer API's NDJSON events. A copy of `UiEvent` in lambdas/sanitizer/core.ts: web/
 * is a separate npm package and must not compile Lambda code. Keep the two in sync.
 *
 * Everything from the network is untrusted, so `parseUiEvent` checks the shape of each line
 * and drops anything it doesn't recognise instead of passing it to React.
 */
export type UiEvent =
  | { type: "accepted" }
  | { type: "session"; sessionId: string; reason?: string }
  | { type: "text"; delta: string }
  | { type: "tool"; name: string }
  | { type: "hook"; name: string; hookType: string; decision?: string; reason?: string }
  | { type: "confirm"; toolUseId: string; hold: Record<string, unknown> }
  | { type: "hold_result"; result: Record<string, unknown> }
  /** Layer 9: the sanitizer's output-guardrail verdict on this request's text, sent before `done`. */
  | { type: "output_check"; status: "passed" | "blocked"; reason?: string }
  | { type: "done"; stopReason: string }
  | { type: "error"; code: string; message: string };

/** Body limits from the sanitizer (MAX_TEXT_CHARS and the session tag check). */
export const MAX_TEXT_CHARS = 2000;
export const SESSION_TAG = "rxgrid_session";

const isStr = (v: unknown): v is string => typeof v === "string";
const optStr = (v: unknown): v is string | undefined => v === undefined || typeof v === "string";
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function parseUiEvent(v: unknown): UiEvent | null {
  if (!isObj(v) || !isStr(v.type)) return null;
  switch (v.type) {
    case "accepted":
      return { type: "accepted" };
    case "session":
      return isStr(v.sessionId) && optStr(v.reason) ? { type: "session", sessionId: v.sessionId, reason: v.reason } : null;
    case "text":
      return isStr(v.delta) ? { type: "text", delta: v.delta } : null;
    case "tool":
      return isStr(v.name) ? { type: "tool", name: v.name } : null;
    case "hook":
      return isStr(v.name) && isStr(v.hookType) && optStr(v.decision) && optStr(v.reason)
        ? { type: "hook", name: v.name, hookType: v.hookType, decision: v.decision, reason: v.reason }
        : null;
    case "confirm":
      return isStr(v.toolUseId) && isObj(v.hold) ? { type: "confirm", toolUseId: v.toolUseId, hold: v.hold } : null;
    case "hold_result":
      return isObj(v.result) ? { type: "hold_result", result: v.result } : null;
    case "output_check":
      return (v.status === "passed" || v.status === "blocked") && optStr(v.reason)
        ? { type: "output_check", status: v.status, reason: v.reason }
        : null;
    case "done":
      return isStr(v.stopReason) ? { type: "done", stopReason: v.stopReason } : null;
    case "error":
      return isStr(v.code) && isStr(v.message) ? { type: "error", code: v.code, message: v.message } : null;
    default:
      return null;
  }
}

/**
 * Split a byte stream into NDJSON lines and parse each into a UiEvent. Handles chunks that
 * end mid-line or mid-character, CRLF, and a last line with no newline. A line that isn't
 * JSON or isn't a known event becomes a `BAD_EVENT` error, so a broken stream is visible.
 */
export async function* readNdjson(body: ReadableStream<Uint8Array>): AsyncGenerator<UiEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const parseLine = (line: string): UiEvent | null => {
    const s = line.trim();
    if (!s) return null;
    let json: unknown;
    try {
      json = JSON.parse(s);
    } catch {
      return { type: "error", code: "BAD_EVENT", message: "The server sent a line that isn't JSON." };
    }
    return parseUiEvent(json) ?? { type: "error", code: "BAD_EVENT", message: "The server sent an event this app doesn't know." };
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const ev = parseLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (ev) yield ev;
      }
    }
    buf += decoder.decode();
    const last = parseLine(buf);
    if (last) yield last;
  } finally {
    reader.releaseLock();
  }
}
