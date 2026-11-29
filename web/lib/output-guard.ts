/**
 * Layer 9: check the assistant's FINAL text with a Bedrock guardrail (ApplyGuardrail,
 * source OUTPUT) before the UI treats it as final.
 *
 * Why here: the harness's `after_invocation` hook runs after the text has already streamed
 * to the person, and streamed text can't be retracted. So the UI shows streamed text as
 * "unverified" and marks it "checked" or replaces it with a refusal once the check returns.
 * The person may have read the text before it is hidden; that gap is the documented limit
 * of this layer (docs/ARCHITECTURE.md, L9).
 *
 * This pass ships two implementations behind one interface:
 *   - mockOutputGuard: a local regex stand-in for MOCK MODE only (not a security control).
 *   - notConfiguredOutputGuard: live mode until the real check is deployed. It reports
 *     "unchecked" instead of pretending the text passed.
 * The real implementation needs an AWS endpoint with `bedrock:ApplyGuardrail` on one
 * guardrail ARN; see the options in docs/ARCHITECTURE.md (L9). It is not built yet.
 */
import type { OutputCheck } from "./chat-state";

export interface OutputGuard {
  check(text: string, signal?: AbortSignal): Promise<OutputCheck>;
}

/** Dosing patterns, the R1 case most likely to slip past the input checks. Demo only. */
const MOCK_BLOCK: { re: RegExp; reason: string }[] = [
  { re: /\b(take|give|administer)\b[^.]{0,60}\b\d+(\.\d+)?\s?(mg|ml|tablets?|capsules?)\b/i, reason: "Denied topic: dosing advice (R1)." },
  { re: /\b(every|once|twice|thrice)\b[^.]{0,20}\b(hours?|daily|a day)\b/i, reason: "Denied topic: dosing advice (R1)." },
  { re: /(₹|\binr\b|\brs\.?)\s?\d/i, reason: "Pricing data (R3)." },
];

export const mockOutputGuard: OutputGuard = {
  async check(text) {
    await new Promise((r) => setTimeout(r, 250));
    const hit = MOCK_BLOCK.find((b) => b.re.test(text));
    return hit ? { status: "blocked", reason: hit.reason } : { status: "passed" };
  },
};

export const notConfiguredOutputGuard: OutputGuard = {
  async check() {
    return { status: "unchecked", reason: "Output guardrail (layer 9) is not deployed yet." };
  },
};
