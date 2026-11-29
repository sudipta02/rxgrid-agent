import { describe, expect, it } from "vitest";
import { initialState, messageText, reduce, type Action, type ChatState } from "./chat-state";
import type { UiEvent } from "./events";

const S1 = "rx-11111111-1111-1111-1111-111111111111";
const S2 = "rx-22222222-2222-2222-2222-222222222222";

function ready(): ChatState {
  return reduce(initialState, { type: "session_started", sessionId: S1 });
}
function sent(state = ready()): ChatState {
  return reduce(state, { type: "user_sent", id: "u1", assistantId: "a1", text: "Find Crocin" });
}
function feed(state: ChatState, events: UiEvent[], messageId = "a1"): ChatState {
  return events.reduce((s, event) => reduce(s, { type: "event", messageId, event } satisfies Action), state);
}
const msg = (s: ChatState, id: string) => s.messages.find((m) => m.id === id)!;

const HOLD = { pharmacy_id: "PH-001", source_pharmacy_id: "PH-003", drug_id: "CROCIN500", batch: "B1", qty: 20, schedule: "OTC" };

describe("chat reducer: text and tools", () => {
  it("merges consecutive text deltas into one text part", () => {
    const s = feed(sent(), [
      { type: "accepted" },
      { type: "text", delta: "Crocin " },
      { type: "text", delta: "is in stock." },
      { type: "done", stopReason: "end_turn" },
    ]);
    expect(msg(s, "a1").parts).toEqual([{ type: "text", text: "Crocin is in stock." }]);
    expect(msg(s, "a1").stopReason).toBe("end_turn");
    expect(s.status).toBe("ready");
  });

  it("keeps tool and hook parts in order between text parts", () => {
    const s = feed(sent(), [
      { type: "text", delta: "Searching." },
      { type: "tool", name: "search_inventory" },
      { type: "hook", name: "result-guard", hookType: "after_tool_call", decision: "allow" },
      { type: "text", delta: "Found it." },
    ]);
    expect(msg(s, "a1").parts.map((p) => p.type)).toEqual(["text", "tool", "hook", "text"]);
    expect(messageText(msg(s, "a1"))).toBe("Searching.Found it.");
  });

  it("marks a hook deny as a deny part with its reason", () => {
    const s = feed(sent(), [{ type: "hook", name: "input-guard", hookType: "before_invocation", decision: "deny", reason: "Dosing" }]);
    expect(msg(s, "a1").parts[0]).toEqual({ type: "hook", name: "input-guard", hookType: "before_invocation", decision: "deny", reason: "Dosing" });
  });

  it("is streaming between send and done, and ignores empty deltas", () => {
    const s = feed(sent(), [{ type: "text", delta: "" }]);
    expect(s.status).toBe("streaming");
    expect(msg(s, "a1").parts).toEqual([]);
  });
});

describe("chat reducer: hold confirmation", () => {
  const awaiting = () =>
    feed(sent(), [
      { type: "tool", name: "create_hold" },
      { type: "confirm", toolUseId: "tu1", hold: HOLD },
      { type: "done", stopReason: "awaiting_confirmation" },
    ]);

  it("a confirm event sets the pending hold and blocks input", () => {
    const s = awaiting();
    expect(s.status).toBe("awaiting_confirmation");
    expect(s.pendingHold).toEqual({ toolUseId: "tu1", hold: HOLD });
    expect(msg(s, "a1").parts.at(-1)).toEqual({ type: "hold_request", toolUseId: "tu1", hold: HOLD });
  });

  it("confirm_sent resolves the request, clears the pending hold and opens a new assistant message", () => {
    let s = reduce(awaiting(), { type: "confirm_sent", toolUseId: "tu1", approve: true, assistantId: "a2" });
    expect(s.pendingHold).toBeUndefined();
    expect(s.status).toBe("streaming");
    expect(msg(s, "a1").parts.at(-1)).toMatchObject({ type: "hold_request", resolution: "approved" });
    s = feed(s, [
      { type: "accepted" },
      { type: "hold_result", result: { ok: true, hold_id: "H1", summary: "Hold placed" } },
      { type: "text", delta: "Done." },
      { type: "done", stopReason: "end_turn" },
    ], "a2");
    expect(msg(s, "a2").parts.map((p) => p.type)).toEqual(["hold_result", "text"]);
    expect(s.status).toBe("ready");
  });

  it("decline is recorded as declined", () => {
    const s = reduce(awaiting(), { type: "confirm_sent", toolUseId: "tu1", approve: false, assistantId: "a2" });
    expect(msg(s, "a1").parts.at(-1)).toMatchObject({ resolution: "declined" });
  });

  it("NO_PENDING_HOLD clears the pending state; HOLD_PENDING keeps it", () => {
    const gone = reduce(awaiting(), { type: "request_failed", messageId: "a1", code: "NO_PENDING_HOLD", message: "x", status: 409 });
    expect(gone.pendingHold).toBeUndefined();
    expect(gone.status).toBe("ready");
    const still = reduce(awaiting(), { type: "request_failed", messageId: "a1", code: "HOLD_PENDING", message: "x", status: 409 });
    expect(still.pendingHold?.toolUseId).toBe("tu1");
    expect(still.status).toBe("awaiting_confirmation");
  });

  it("awaiting_confirmation without a confirm event doesn't lock the input", () => {
    const s = feed(sent(), [{ type: "done", stopReason: "awaiting_confirmation" }]);
    expect(s.status).toBe("ready");
  });
});

describe("chat reducer: sessions", () => {
  it("takes the first session id from the server", () => {
    const s = feed(sent({ ...initialState, status: "ready" }), [{ type: "session", sessionId: S1 }]);
    expect(s.sessionId).toBe(S1);
    expect(s.banner).toBeUndefined();
  });

  it("after hook_stopped switches to the new session and raises a banner", () => {
    const s = feed(sent(), [
      { type: "hook", name: "result-guard", hookType: "after_tool_call", decision: "deny", reason: "prompt attack" },
      { type: "session", sessionId: S2, reason: "A safety check stopped this conversation." },
      { type: "done", stopReason: "hook_stopped" },
    ]);
    expect(s.sessionId).toBe(S2);
    expect(s.status).toBe("ready");
    expect(s.banner).toEqual({ kind: "rotated", message: "A safety check stopped this conversation." });
    expect(msg(s, "a1").parts.map((p) => p.type)).toEqual(["hook", "session_rotated"]);
  });

  it("SESSION_INVALID drops the session and asks for a new one", () => {
    const s = reduce(sent(), { type: "request_failed", messageId: "a1", code: "SESSION_INVALID", message: "gone", status: 403 });
    expect(s.sessionId).toBeUndefined();
    expect(s.status).toBe("no_session");
    expect(s.banner?.kind).toBe("session_invalid");
  });

  it("a new conversation clears the thread only when asked", () => {
    const s = feed(sent(), [{ type: "done", stopReason: "end_turn" }]);
    expect(reduce(s, { type: "session_started", sessionId: S2 }).messages).toHaveLength(2);
    expect(reduce(s, { type: "session_started", sessionId: S2, clear: true }).messages).toHaveLength(0);
  });
});

describe("chat reducer: errors and layer 9", () => {
  it("request errors become error parts with their code and status", () => {
    const s = reduce(sent(), { type: "request_failed", messageId: "a1", code: "RESERVED_TEXT", message: "no", status: 400 });
    expect(msg(s, "a1").parts).toEqual([{ type: "error", code: "RESERVED_TEXT", message: "no", status: 400 }]);
    expect(s.status).toBe("ready");
  });

  it("an in-stream error event is shown and the input unlocks", () => {
    const s = feed(sent(), [{ type: "error", code: "TOO_MANY_ROUNDS", message: "too many" }]);
    expect(msg(s, "a1").parts.at(-1)).toMatchObject({ type: "error", code: "TOO_MANY_ROUNDS" });
    expect(s.status).toBe("ready");
  });

  it("a stream that ends without done is reported", () => {
    const s = reduce(feed(sent(), [{ type: "text", delta: "half" }]), { type: "stream_ended", messageId: "a1" });
    expect(msg(s, "a1").parts.at(-1)).toMatchObject({ type: "error", code: "STREAM_ENDED" });
    expect(s.status).toBe("ready");
  });

  it("stores the server's output_check verdict on the message", () => {
    const blocked = feed(sent(), [{ type: "text", delta: "x" }, { type: "output_check", status: "blocked", reason: "topic:DosingAdvice" }]);
    expect(msg(blocked, "a1").outputCheck).toEqual({ status: "blocked", reason: "topic:DosingAdvice" });
    const passed = feed(sent(), [{ type: "output_check", status: "passed" }]);
    expect(msg(passed, "a1").outputCheck).toEqual({ status: "passed" });
  });

  it("a reply without a verdict is marked unchecked, but never overrides one", () => {
    const none = reduce(sent(), { type: "output_unchecked", messageId: "a1", reason: "No check." });
    expect(msg(none, "a1").outputCheck).toEqual({ status: "unchecked", reason: "No check." });
    const had = reduce(feed(sent(), [{ type: "output_check", status: "passed" }]), { type: "output_unchecked", messageId: "a1", reason: "x" });
    expect(msg(had, "a1").outputCheck).toEqual({ status: "passed" });
  });
});
