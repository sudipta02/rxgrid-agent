/**
 * Chat state for the RxGrid UI: a pure reducer from sanitizer UiEvents to messages and parts.
 * React-free so it can be unit tested (chat-state.test.ts).
 *
 * The session id is only ever taken from the server (`session` events); the UI never invents
 * one. After `hook_stopped` the server revokes the old session and sends a new id with a
 * reason; the reducer switches to it and raises a banner.
 */
import type { UiEvent } from "./events";

export type HookDecision = "allow" | "deny" | "unknown";

export type Part =
  | { type: "text"; text: string }
  | { type: "tool"; name: string }
  | { type: "hook"; name: string; hookType: string; decision: HookDecision; reason?: string }
  | { type: "hold_request"; toolUseId: string; hold: Record<string, unknown>; resolution?: "approved" | "declined" }
  | { type: "hold_result"; result: Record<string, unknown> }
  | { type: "session_rotated"; reason: string }
  | { type: "error"; code: string; message: string; status?: number };

/**
 * Layer 9: the output guardrail's verdict on an assistant message's text. Set by the sanitizer's
 * `output_check` event; "unchecked" when a stream with text ended without one.
 */
export type OutputCheck =
  | { status: "passed" }
  | { status: "blocked"; reason: string }
  | { status: "unchecked"; reason: string };

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  parts: Part[];
  /** Set by `done`. A message is final only once its text has passed the output check. */
  stopReason?: string;
  outputCheck?: OutputCheck;
}

export type Status =
  | "starting" // waiting for POST /sessions
  | "ready"
  | "streaming"
  | "awaiting_confirmation"
  | "no_session"; // the session is gone (403 SESSION_INVALID or failed to start)

export interface ChatState {
  sessionId?: string;
  status: Status;
  messages: ChatMessage[];
  pendingHold?: { toolUseId: string; hold: Record<string, unknown> };
  /** Shown above the thread until dismissed. */
  banner?: { kind: "rotated" | "session_invalid" | "error"; message: string };
}

export const initialState: ChatState = { status: "starting", messages: [] };

export type Action =
  /** `clear` empties the thread (an explicit "New conversation"). */
  | { type: "session_started"; sessionId: string; clear?: boolean }
  | { type: "session_failed"; code: string; message: string; status?: number }
  | { type: "user_sent"; id: string; assistantId: string; text: string }
  | { type: "confirm_sent"; toolUseId: string; approve: boolean; assistantId: string }
  /** A UiEvent from the stream of the assistant message `messageId`. */
  | { type: "event"; messageId: string; event: UiEvent }
  /** A non-2xx response or a network failure before/while streaming. */
  | { type: "request_failed"; messageId: string; code: string; message: string; status?: number }
  /** The stream ended without a `done` (dropped connection, Lambda timeout). */
  | { type: "stream_ended"; messageId: string }
  /** The stream ended with text but no `output_check`: record that it was never checked. */
  | { type: "output_unchecked"; messageId: string; reason: string }
  | { type: "dismiss_banner" };

export function normalizeDecision(d: string | undefined): HookDecision {
  const s = (d ?? "").toLowerCase();
  if (s === "allow" || s === "allowed" || s === "proceed") return "allow";
  if (s === "deny" || s === "denied" || s === "block" || s === "blocked" || s === "stop") return "deny";
  return "unknown";
}

/** The assistant text of a message (what layer 9 checks). */
export function messageText(m: ChatMessage): string {
  return m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
}

function updateMessage(state: ChatState, id: string, f: (m: ChatMessage) => ChatMessage): ChatState {
  return { ...state, messages: state.messages.map((m) => (m.id === id ? f(m) : m)) };
}

function addPart(state: ChatState, id: string, part: Part): ChatState {
  return updateMessage(state, id, (m) => {
    const last = m.parts[m.parts.length - 1];
    if (part.type === "text" && last?.type === "text") {
      return { ...m, parts: [...m.parts.slice(0, -1), { type: "text", text: last.text + part.text }] };
    }
    return { ...m, parts: [...m.parts, part] };
  });
}

/** Error codes after which the conversation can't continue in this session. */
const SESSION_GONE = new Set(["SESSION_INVALID", "BAD_SESSION_ID"]);

export function reduce(state: ChatState, action: Action): ChatState {
  switch (action.type) {
    case "session_started":
      return {
        ...state,
        sessionId: action.sessionId,
        status: "ready",
        pendingHold: undefined,
        banner: undefined,
        messages: action.clear ? [] : state.messages,
      };

    case "session_failed":
      return {
        ...state,
        sessionId: undefined,
        status: "no_session",
        banner: { kind: "error", message: `${action.message} (${action.code})` },
      };

    case "user_sent":
      return {
        ...state,
        status: "streaming",
        banner: state.banner?.kind === "rotated" ? state.banner : undefined,
        messages: [
          ...state.messages,
          { id: action.id, role: "user", parts: [{ type: "text", text: action.text }] },
          { id: action.assistantId, role: "assistant", parts: [] },
        ],
      };

    case "confirm_sent": {
      const resolved: ChatState = {
        ...state,
        status: "streaming",
        pendingHold: undefined,
        messages: state.messages.map((m) => ({
          ...m,
          parts: m.parts.map((p) =>
            p.type === "hold_request" && p.toolUseId === action.toolUseId
              ? { ...p, resolution: action.approve ? ("approved" as const) : ("declined" as const) }
              : p,
          ),
        })),
      };
      return { ...resolved, messages: [...resolved.messages, { id: action.assistantId, role: "assistant", parts: [] }] };
    }

    case "event":
      return applyEvent(state, action.messageId, action.event);

    case "request_failed": {
      const s = addPart(state, action.messageId, {
        type: "error",
        code: action.code,
        message: action.message,
        status: action.status,
      });
      return afterError(s, action.code);
    }

    case "stream_ended":
      if (state.status !== "streaming") return state;
      return {
        ...addPart(state, action.messageId, {
          type: "error",
          code: "STREAM_ENDED",
          message: "The connection closed before the agent finished. Try again.",
        }),
        status: "ready",
      };

    case "output_unchecked":
      return updateMessage(state, action.messageId, (m) =>
        m.outputCheck ? m : { ...m, outputCheck: { status: "unchecked", reason: action.reason } },
      );

    case "dismiss_banner":
      return { ...state, banner: undefined };
  }
}

function afterError(state: ChatState, code: string): ChatState {
  if (SESSION_GONE.has(code)) {
    return {
      ...state,
      sessionId: undefined,
      status: "no_session",
      pendingHold: undefined,
      banner: { kind: "session_invalid", message: "This conversation is no longer available. Start a new one." },
    };
  }
  // HOLD_PENDING: the server still has a hold waiting, so keep the dialog's state.
  if (code === "HOLD_PENDING" && state.pendingHold) return { ...state, status: "awaiting_confirmation" };
  // NO_PENDING_HOLD: the hold was already resolved (double click, other tab): nothing is pending.
  if (code === "NO_PENDING_HOLD") return { ...state, status: "ready", pendingHold: undefined };
  if (code === "UNAUTHENTICATED" || code === "UNAUTHORIZED") {
    return { ...state, status: "ready", banner: { kind: "error", message: "Your sign-in has expired. Sign in again." } };
  }
  return { ...state, status: state.pendingHold ? "awaiting_confirmation" : "ready" };
}

function applyEvent(state: ChatState, id: string, ev: UiEvent): ChatState {
  switch (ev.type) {
    case "accepted":
      return state;
    case "text":
      return ev.delta ? addPart(state, id, { type: "text", text: ev.delta }) : state;
    case "tool":
      return addPart(state, id, { type: "tool", name: ev.name });
    case "hook":
      return addPart(state, id, {
        type: "hook",
        name: ev.name,
        hookType: ev.hookType,
        decision: normalizeDecision(ev.decision),
        reason: ev.reason,
      });
    case "confirm":
      return {
        ...addPart(state, id, { type: "hold_request", toolUseId: ev.toolUseId, hold: ev.hold }),
        pendingHold: { toolUseId: ev.toolUseId, hold: ev.hold },
      };
    case "hold_result":
      return addPart(state, id, { type: "hold_result", result: ev.result });
    case "output_check":
      return updateMessage(state, id, (m) => ({
        ...m,
        outputCheck:
          ev.status === "passed"
            ? { status: "passed" }
            : { status: "blocked", reason: ev.reason ?? "Output guardrail intervened." },
      }));
    case "session": {
      if (!state.sessionId || state.sessionId === ev.sessionId) return { ...state, sessionId: ev.sessionId };
      // A new id mid-conversation: the server revoked the old session (hook_stopped).
      const reason = ev.reason ?? "This conversation was stopped, so a new one was started.";
      return {
        ...addPart(state, id, { type: "session_rotated", reason }),
        sessionId: ev.sessionId,
        pendingHold: undefined,
        banner: { kind: "rotated", message: reason },
      };
    }
    case "done": {
      const s = updateMessage(state, id, (m) => ({ ...m, stopReason: ev.stopReason }));
      return { ...s, status: ev.stopReason === "awaiting_confirmation" && s.pendingHold ? "awaiting_confirmation" : "ready" };
    }
    case "error":
      return afterError(addPart(state, id, { type: "error", code: ev.code, message: ev.message }), ev.code);
  }
}
