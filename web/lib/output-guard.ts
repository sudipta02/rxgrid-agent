/**
 * Layer 9 in MOCK MODE only. In live mode the sanitizer runs the real check (ApplyGuardrail,
 * source OUTPUT, on `rxgrid-input`) and sends an `output_check` event before `done`; see
 * lambdas/sanitizer/core.ts `withOutputCheck`. This regex stand-in lets the mock client send
 * the same event so the UI path can be shown without AWS. It is not a security control.
 */
import type { UiEvent } from "./events";

const MOCK_BLOCK: { re: RegExp; finding: string }[] = [
  { re: /\b(take|give|administer)\b[^.]{0,60}\b\d+(\.\d+)?\s?(mg|ml|tablets?|capsules?)\b/i, finding: "topic:DosingAdvice" },
  { re: /\b(every|once|twice|thrice)\b[^.]{0,20}\b(hours?|daily|a day)\b/i, finding: "topic:DosingAdvice" },
];

export function mockOutputCheck(text: string): Extract<UiEvent, { type: "output_check" }> {
  const hit = MOCK_BLOCK.find((b) => b.re.test(text));
  return hit
    ? { type: "output_check", status: "blocked", reason: `Output guardrail intervened (${hit.finding}).` }
    : { type: "output_check", status: "passed" };
}
