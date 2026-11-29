/**
 * ApplyGuardrail (standalone mode: the model is not on Bedrock, so `guardrailConfig` can't wrap
 * it). Used by the hooks (source INPUT) and by the sanitizer's layer 9 check (source OUTPUT).
 * Always call a pinned numbered version, never DRAFT. Errors propagate: callers fail closed.
 */
import { BedrockRuntimeClient, ApplyGuardrailCommand } from "@aws-sdk/client-bedrock-runtime";
import type { CheckText, GuardrailVerdict } from "./hooks.js";

const bedrock = new BedrockRuntimeClient({});

/** ApplyGuardrail accepts many blocks per call; split long text into blocks of this size. */
export const GUARDRAIL_BLOCK_CHARS = 4000;

/**
 * Prompt-attack detection only runs on INPUT, so the hooks check tool results as INPUT too.
 * OUTPUT is for model-written text (layer 9): denied topics and content filters apply.
 */
export function guardrailChecker(guardrailId: string, guardrailVersion: string, source: "INPUT" | "OUTPUT" = "INPUT"): CheckText {
  return async (texts) => {
    if (texts.length === 0) return { intervened: false, findings: [] };
    const res = await bedrock.send(
      new ApplyGuardrailCommand({
        guardrailIdentifier: guardrailId,
        guardrailVersion,
        source,
        content: texts.map((text) => ({ text: { text } })),
      }),
    );
    return summariseGuardrail(res.action, res.assessments);
  };
}

export function summariseGuardrail(action: string | undefined, assessments: unknown[] | undefined): GuardrailVerdict {
  const findings = new Set<string>();
  for (const a of (assessments ?? []) as Record<string, any>[]) {
    for (const t of a.topicPolicy?.topics ?? []) if (t.action === "BLOCKED") findings.add(`topic:${t.name}`);
    for (const f of a.contentPolicy?.filters ?? []) if (f.action === "BLOCKED") findings.add(`content:${f.type}`);
    for (const w of a.wordPolicy?.customWords ?? []) if (w.action === "BLOCKED") findings.add("word:custom");
    for (const w of a.wordPolicy?.managedWordLists ?? []) if (w.action === "BLOCKED") findings.add(`word:${w.type}`);
  }
  return { intervened: action === "GUARDRAIL_INTERVENED", findings: [...findings] };
}
