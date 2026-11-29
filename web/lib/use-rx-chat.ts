"use client";
/**
 * useRxChat: the chat hook. Runs one request at a time against a SanitizerClient (real or
 * mock), feeds every UiEvent through the pure reducer in chat-state.ts, and runs the layer 9
 * output check on each assistant message once its stream is done.
 */
import { useCallback, useEffect, useReducer, useRef } from "react";
import { initialState, reduce, type ChatState } from "./chat-state";
import { ApiCallError, type SanitizerClient } from "./client";
import type { UiEvent } from "./events";
import type { OutputGuard } from "./output-guard";

const newMsgId = () => crypto.randomUUID();

export interface RxChat {
  state: ChatState;
  send(text: string): Promise<void>;
  confirmHold(approve: boolean): Promise<void>;
  newConversation(): Promise<void>;
  stop(): void;
  dismissBanner(): void;
}

export function useRxChat(client: SanitizerClient, guard: OutputGuard): RxChat {
  const [state, dispatch] = useReducer(reduce, initialState);
  const stateRef = useRef(state);
  stateRef.current = state;
  const abortRef = useRef<AbortController | null>(null);

  const startSession = useCallback(async (clear = false) => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      dispatch({ type: "session_started", sessionId: await client.createSession(ac.signal), clear });
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      const err = e instanceof ApiCallError ? e : new ApiCallError(0, "NETWORK", "Couldn't start a conversation.");
      dispatch({ type: "session_failed", code: err.code, message: err.message, status: err.status });
    }
  }, [client]);

  useEffect(() => {
    void startSession();
    return () => abortRef.current?.abort();
  }, [startSession]);

  const run = useCallback(
    async (messageId: string, events: (signal: AbortSignal) => AsyncIterable<UiEvent>) => {
      const ac = new AbortController();
      abortRef.current = ac;
      let sawDone = false;
      let text = "";
      try {
        for await (const event of events(ac.signal)) {
          dispatch({ type: "event", messageId, event });
          if (event.type === "text") text += event.delta;
          if (event.type === "done") sawDone = true;
        }
        if (!sawDone) dispatch({ type: "stream_ended", messageId });
      } catch (e) {
        if ((e as Error).name === "AbortError") {
          dispatch({ type: "request_failed", messageId, code: "STOPPED", message: "Stopped." });
        } else {
          const err = e instanceof ApiCallError ? e : new ApiCallError(0, "NETWORK", "The connection failed. Try again.");
          dispatch({ type: "request_failed", messageId, code: err.code, message: err.message, status: err.status });
        }
      } finally {
        if (abortRef.current === ac) abortRef.current = null;
      }
      // Layer 9: check the final text once the stream is over (see output-guard.ts).
      if (text.trim()) {
        dispatch({ type: "output_checked", messageId, check: { status: "pending" } });
        try {
          dispatch({ type: "output_checked", messageId, check: await guard.check(text) });
        } catch {
          dispatch({ type: "output_checked", messageId, check: { status: "unchecked", reason: "The output check failed." } });
        }
      }
    },
    [guard],
  );

  const send = useCallback(
    async (raw: string) => {
      const s = stateRef.current;
      const text = raw.trim();
      if (!text || !s.sessionId || s.status !== "ready") return;
      const sessionId = s.sessionId;
      const assistantId = newMsgId();
      dispatch({ type: "user_sent", id: newMsgId(), assistantId, text });
      await run(assistantId, (signal) => client.chat(sessionId, text, signal));
    },
    [client, run],
  );

  const confirmHold = useCallback(
    async (approve: boolean) => {
      const s = stateRef.current;
      if (!s.sessionId || !s.pendingHold) return;
      const { sessionId } = s;
      const { toolUseId } = s.pendingHold;
      const assistantId = newMsgId();
      dispatch({ type: "confirm_sent", toolUseId, approve, assistantId });
      await run(assistantId, (signal) => client.confirm(sessionId, toolUseId, approve, signal));
    },
    [client, run],
  );

  return {
    state,
    send,
    confirmHold,
    newConversation: () => startSession(true),
    stop: () => abortRef.current?.abort(),
    dismissBanner: () => dispatch({ type: "dismiss_banner" }),
  };
}
