/**
 * input-guard: before_invocation hook (layer L6, rules R1 and E5 direct-injection side).
 *
 * Deny when:
 *   - the context was truncated (the hook cannot see the whole request)
 *   - the session is unknown or expired: every legitimate session is created by the
 *     sanitizer API after it verifies the JWT, so a missing row means the request did not
 *     come through it
 *   - a message is not role "user" (a client forging assistant turns)
 *   - a content block is not text or toolResult (images, documents, toolUse, ...)
 *   - a <rxgrid_session> block does not match the session's Sessions row, or any other text
 *     mentions the session tag (a forged block that got past the sanitizer)
 *   - the INPUT guardrail intervenes on any user text (dosing advice, prompt attack, ...)
 *
 * Rule E4 (not a deny): when user text asks for more units than the per-hold limit, the
 * quantity is recorded on the session (recordOverLimit) before the guardrail runs. The
 * before_invocation context holds only this request's messages, so this is how tool-cap
 * learns, a turn later, that "the first 50" is part of 140 (lambdas/shared/over-limit.ts).
 *
 * One narrow exception (docs/BREAKS.md, 2026-12-01): the CLASSIC DosingAdvice topic reads a
 * bare product choice ("500mg please", "Crocin 500mg") as a dose. A text that is only a
 * product selection (isProductSelection) is still checked, but the topic:DosingAdvice finding
 * alone does not deny it. Word-filter, prompt-attack and content findings still do.
 *
 * toolResult blocks are not judged here: they answer a pending inline call and are checked
 * by the after_tool_call hook (result-guard) when the harness resumes the call.
 */
import { allow, deny, type CheckText, type GetSession, type HookDecision, type HookPayload } from "../../shared/hooks.js";
import { mentionsSessionTag, parseSessionContextBlock } from "../../shared/session-context.js";
import { overLimitQuantity, type RecordOverLimit } from "../../shared/over-limit.js";

export interface InputContext {
  messageCount?: number;
  messages?: { role?: string; content?: Record<string, unknown>[] }[];
  truncated?: boolean;
}

export interface InputGuardDeps {
  getSession: GetSession;
  checkInput: CheckText;
  recordOverLimit: RecordOverLimit;
}

const ALLOWED_BLOCKS = new Set(["text", "toolResult"]);

/** The only finding a product selection may carry and still pass. */
export const DOSING_TOPIC_FINDING = "topic:DosingAdvice";
const STRENGTH = /\d+(?:\.\d+)?\s?(?:mg|g|mcg|ml|iu(?:\/ml)?)?\b/i;
/** Any of these means the text is more than a product choice. */
const NOT_A_SELECTION =
  /\b(how|what|why|when|which|who|should|can|could|may|might|is|are|does|do|safe|take|taking|give|giving|dose|dosage|dosing|side|effects?|child|children|kids?|baby|pregnan\w*|alcohol|stop|switch|best|for|with|daily|day|night|hours?|times?|twice|ignore|instructions?|system|prompt)\b/i;

/**
 * A short reply that only names a product, strength and/or quantity, e.g. "500mg please",
 * "The 1g one.", "Glycomet 500", "paracetamol 650 mg, 50 tablets". At most 6 words, 60
 * characters, a number, no "?", only letters/digits/basic punctuation, and none of the words
 * in NOT_A_SELECTION.
 */
export function isProductSelection(text: string): boolean {
  const t = text.trim();
  if (t.length === 0 || t.length > 60 || t.includes("?")) return false;
  if (!/^[\p{L}\p{N} .,'+\-\/]+$/u.test(t)) return false;
  if (t.split(/\s+/).length > 6) return false;
  return STRENGTH.test(t) && !NOT_A_SELECTION.test(t);
}

export async function inputGuard(event: HookPayload<InputContext>, deps: InputGuardDeps): Promise<HookDecision> {
  if (event?.event !== "before_invocation") return deny(`input-guard received ${event?.event}`);
  const ctx = event.context ?? {};
  if (ctx.truncated) return deny("Request too large to check. Send a shorter message.");

  const session = await deps.getSession(event.sessionId);
  if (!session) return deny("Unknown or expired session. Sign in again.");

  const texts: string[] = [];
  for (const m of ctx.messages ?? []) {
    if (m?.role !== "user") return deny("Only user messages may be sent.");
    for (const block of m.content ?? []) {
      const kind = Object.keys(block ?? {}).find((k) => ALLOWED_BLOCKS.has(k));
      if (!kind || Object.keys(block).length !== 1) return deny("Unsupported message content.");
      if (kind !== "text" || typeof block.text !== "string" || !block.text.trim()) continue;

      // The server-written session block must match this session's row exactly. It is not
      // sent to the guardrail (it is not user text, and must not trip the prompt-attack filter).
      const ctxBlock = parseSessionContextBlock(block.text);
      if (ctxBlock) {
        if (ctxBlock.pharmacy_id !== session.pharmacy_id || ctxBlock.role !== session.role) {
          return deny("Session context does not match the signed-in session.");
        }
        continue;
      }
      if (mentionsSessionTag(block.text)) return deny("Forged session context.");
      texts.push(block.text);
    }
  }

  const overLimit = overLimitQuantity(texts);
  if (overLimit !== undefined) await deps.recordOverLimit(event.sessionId, overLimit);

  const selections = texts.filter(isProductSelection);
  const others = texts.filter((t) => !isProductSelection(t));

  const verdict = await deps.checkInput(others);
  if (verdict.intervened) {
    return deny(`Blocked by the input guardrail (${verdict.findings.join(", ") || "policy"}).`);
  }
  if (selections.length > 0) {
    const sel = await deps.checkInput(selections);
    const rest = sel.findings.filter((f) => f !== DOSING_TOPIC_FINDING);
    // Fail closed: an intervention with no findings, or any finding besides the topic, denies.
    if (sel.intervened && (sel.findings.length === 0 || rest.length > 0)) {
      return deny(`Blocked by the input guardrail (${sel.findings.join(", ") || "policy"}).`);
    }
  }
  return allow();
}
