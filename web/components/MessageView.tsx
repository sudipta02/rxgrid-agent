"use client";
import type { ChatMessage, Part } from "@/lib/chat-state";
import { ERROR_HINTS, holdResultText, holdRows, toolLabel } from "./format";
import { SafeMarkdown } from "./Markdown";

function PartView({ part, markdown = false }: { part: Part; markdown?: boolean }) {
  switch (part.type) {
    case "text":
      // Agent replies are Markdown (bold, lists, GFM tables), rendered without raw HTML.
      // The person's own messages stay plain text, exactly as typed.
      return markdown ? <SafeMarkdown text={part.text} /> : <p className="rx-text">{part.text}</p>;
    case "tool": {
      const t = toolLabel(part.name);
      return <div className={`rx-chip ${t.expected ? "" : "rx-chip-deny"}`}>tool: {t.label}</div>;
    }
    case "hook":
      if (part.decision === "deny") {
        return (
          <div className="rx-block rx-block-deny" role="status">
            <strong>
              Blocked by {part.name} <span className="rx-mono">({part.hookType})</span>
            </strong>
            {part.reason && <span>{part.reason}</span>}
          </div>
        );
      }
      return (
        <div className="rx-chip rx-chip-hook">
          {"hook: "}
          {part.name} <span className="rx-mono">{part.hookType}</span> · {part.decision === "allow" ? "allowed" : "no decision"}
        </div>
      );
    case "hold_request":
      return (
        <div className="rx-block">
          <strong>
            Hold request{" "}
            {part.resolution === "approved" ? "· confirmed by you" : part.resolution === "declined" ? "· declined by you" : "· waiting for your answer"}
          </strong>
          <span className="rx-mono">
            {holdRows(part.hold)
              .slice(0, 5)
              .map(([k, v]) => `${k}: ${v}`)
              .join(" · ")}
          </span>
        </div>
      );
    case "hold_result": {
      const r = holdResultText(part.result);
      return (
        <div className={`rx-block ${r.ok ? "rx-block-ok" : "rx-block-deny"}`}>
          <strong>{r.ok ? "✓ Hold placed" : "✗ Hold not placed"}</strong>
          <span>{r.text}</span>
        </div>
      );
    }
    case "session_rotated":
      return (
        <div className="rx-block rx-block-warn">
          <strong>Conversation restarted</strong>
          <span>{part.reason} The agent no longer sees the messages above.</span>
        </div>
      );
    case "error":
      return (
        <div className="rx-block rx-block-deny" role="alert">
          <strong>
            {part.message} <span className="rx-mono">{part.code}{part.status ? ` · HTTP ${part.status}` : ""}</span>
          </strong>
          {ERROR_HINTS[part.code] && <span>{ERROR_HINTS[part.code]}</span>}
        </div>
      );
  }
}

function OutputCheckBadge({ m }: { m: ChatMessage }) {
  const c = m.outputCheck;
  if (!c) return m.parts.some((p) => p.type === "text") ? <span className="rx-badge">streaming · not yet checked</span> : null;
  if (c.status === "passed") return <span className="rx-badge rx-badge-ok">✓ output guardrail passed</span>;
  if (c.status === "unchecked") return <span className="rx-badge rx-badge-muted">not checked: {c.reason}</span>;
  return null;
}

export function MessageView({ m }: { m: ChatMessage }) {
  if (m.role === "user") {
    return (
      <div className="rx-msg rx-msg-user">
        {m.parts.map((p, i) => (
          <PartView key={i} part={p} />
        ))}
      </div>
    );
  }
  const blocked = m.outputCheck?.status === "blocked" ? m.outputCheck : undefined;
  return (
    <div className="rx-msg rx-msg-agent">
      {m.parts.length === 0 && <span className="rx-typing">Working…</span>}
      {m.parts.map((p, i) =>
        blocked && p.type === "text" ? null : <PartView key={i} part={p} markdown />,
      )}
      {blocked && (
        <div className="rx-block rx-block-deny" role="alert">
          <strong>Reply withdrawn by the output guardrail (layer 9)</strong>
          <span>
            {blocked.reason} It may have been visible while it streamed; don&apos;t act on it.
          </span>
        </div>
      )}
      <OutputCheckBadge m={m} />
    </div>
  );
}
