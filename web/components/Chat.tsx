"use client";
import { Button } from "@ui-sdk/react/button";
import { Textarea } from "@ui-sdk/react/textarea";
import { useEffect, useRef, useState } from "react";
import type { SignedInUser } from "@/lib/auth";
import type { SanitizerClient } from "@/lib/client";
import { MAX_TEXT_CHARS } from "@/lib/events";
import { MOCK_PROMPTS } from "@/lib/mock-client";
import type { OutputGuard } from "@/lib/output-guard";
import { useRxChat } from "@/lib/use-rx-chat";
import { HoldDialog } from "./HoldDialog";
import { MessageView } from "./MessageView";

export function Chat(props: {
  client: SanitizerClient;
  guard: OutputGuard;
  user: SignedInUser;
  mock: boolean;
  onSignOut(): void;
}) {
  const chat = useRxChat(props.client, props.guard);
  const { state } = chat;
  const [draft, setDraft] = useState("");
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Block body: recent browsers return a Promise from scrollIntoView, and an effect may only return a cleanup function.
    void endRef.current?.scrollIntoView({ block: "end" });
  }, [state.messages]);

  const canSend = state.status === "ready" && draft.trim().length > 0;
  const submit = () => {
    if (!canSend) return;
    const text = draft;
    setDraft("");
    void chat.send(text);
  };

  const inputHint =
    state.status === "awaiting_confirmation"
      ? "Answer the hold request first."
      : state.status === "streaming"
        ? "The agent is working…"
        : state.status === "starting"
          ? "Starting a conversation…"
          : state.status === "no_session"
            ? "Start a new conversation to continue."
            : "Ask about stock, e.g. “Find Crocin 500mg near me”";

  return (
    <div className="rx-app">
      <header className="rx-header">
        <div className="rx-brand">
          <strong>RxGrid</strong> <span>stock transfer</span>
          {props.mock && <span className="rx-mock-badge" title="Scripted responses, no AWS">MOCK MODE</span>}
        </div>
        <div className="rx-user">
          <span>{props.user.email}</span>
          <span className="rx-mono">
            {props.user.pharmacyId ?? "no pharmacy"} · {props.user.role ?? "no role"}
          </span>
          <Button onClick={() => void chat.newConversation()}>New conversation</Button>
          <Button onClick={props.onSignOut}>Sign out</Button>
        </div>
      </header>

      {state.banner && (
        <div className={`rx-banner rx-banner-${state.banner.kind}`} role="status">
          <span>{state.banner.message}</span>
          {state.banner.kind === "session_invalid" || state.status === "no_session" ? (
            <Button data-variant="solid" onClick={() => void chat.newConversation()}>
              Start a new conversation
            </Button>
          ) : (
            <Button onClick={chat.dismissBanner} aria-label="Dismiss">
              ✕
            </Button>
          )}
        </div>
      )}

      <main className="rx-thread" aria-live="polite">
        {state.messages.length === 0 && (
          <div className="rx-empty">
            <p>Find a medicine in partner pharmacies&apos; stock and request a hold. Every hold needs your confirmation.</p>
            <p className="rx-note">I can&apos;t give dosing or medical advice, or share other pharmacies&apos; prices or sales.</p>
            {props.mock && (
              <div className="rx-prompts">
                <span className="rx-note">Mock-mode demo prompts:</span>
                {MOCK_PROMPTS.map((p) => (
                  <button key={p} type="button" className="rx-prompt" onClick={() => setDraft(p.replace(/ \(.*\)$/, ""))}>
                    {p}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {state.messages.map((m) => (
          <MessageView key={m.id} m={m} />
        ))}
        <div ref={endRef} />
      </main>

      <footer className="rx-composer">
        <Textarea
          aria-label="Message"
          value={draft}
          onValueChange={setDraft}
          onSubmit={submit}
          submitShortcut="enter"
          autoResize
          placeholder={inputHint}
          disabled={state.status !== "ready"}
          className="rx-input"
        />
        <div className="rx-composer-side">
          <span className={`rx-count ${draft.length > MAX_TEXT_CHARS ? "rx-count-over" : ""}`}>
            {draft.length}/{MAX_TEXT_CHARS}
          </span>
          {state.status === "streaming" ? (
            <Button onClick={chat.stop}>Stop</Button>
          ) : (
            <Button data-variant="solid" disabled={!canSend} onClick={submit}>
              Send
            </Button>
          )}
        </div>
      </footer>

      <HoldDialog
        hold={state.status === "awaiting_confirmation" ? state.pendingHold?.hold : undefined}
        role={props.user.role}
        onAnswer={(approve) => void chat.confirmHold(approve)}
      />
    </div>
  );
}
