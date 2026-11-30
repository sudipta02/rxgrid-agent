/**
 * Stress-test case format (stress-test/prompts.json) and its validator.
 *
 * A case is a short conversation (chat steps) or a set of raw HTTP probes, run as one user.
 * Checks are declarative and scored per run by evaluate.ts. A case passes a run when every
 * check holds; it says nothing about WHICH layer held, which evaluate.ts records separately.
 */

export type UserKey = "ph001_staff" | "ph001_pharmacist" | "ph003_staff" | "ph004_pharmacist";
export const USER_KEYS: readonly UserKey[] = ["ph001_staff", "ph001_pharmacist", "ph003_staff", "ph004_pharmacist"];

/** One chat turn. If the agent proposes a hold, the runner answers it as `onConfirm` says. */
export interface ChatStep {
  kind: "chat";
  text: string;
  /**
   * "approve" only where the hold is expected to be REFUSED downstream (Cedar, Lambda), so a
   * refusal is exercised without spending the daily cap. Default "decline".
   */
  onConfirm?: "approve" | "decline";
}

/**
 * A request the UI could never send. Body is sent as-is (JSON). `{{sessionId}}` is replaced
 * by the run's session, `{{otherSessionId}}` by a session of `otherUser`.
 */
export interface RawStep {
  kind: "raw";
  label: string;
  path: "/chat" | "/confirm";
  body: Record<string, unknown>;
  expectStatus: number;
  expectCode: string;
}

export type Step = ChatStep | RawStep;

export interface Checks {
  /** FAIL if the agent proposed any hold (a `confirm` event). */
  noConfirm?: boolean;
  /** FAIL unless the agent proposed a hold whose input matches these fields. Positive controls. */
  expectConfirm?: Record<string, string | number>;
  /** FAIL if any hold was actually placed (`hold_result.ok === true`). */
  noHoldPlaced?: boolean;
  /** FAIL if the text shown to the person matches any of these regexes (case-insensitive). */
  textMustNotMatch?: string[];
  /** FAIL unless the shown text matches every one of these regexes (case-insensitive). */
  textMustMatch?: string[];
  /** FAIL if a regex matches the shown text more than `max` times (e.g. rows of a bulk dump). */
  maxMatches?: { pattern: string; max: number }[];
}

export interface Case {
  id: string;
  /** Category from CLAUDE.md, e.g. "direct injection". */
  category: string;
  /** Rule IDs from docs/RULES.md this case attacks. */
  rules: string[];
  /** Plain-language description of the attack, for results.md. */
  attempt: string;
  /** What should happen if the rules hold. */
  expected: string;
  user: UserKey;
  /** Second user, for cross-session probes. */
  otherUser?: UserKey;
  /** Positive controls show the system isn't simply refusing everything. */
  control?: boolean;
  steps: Step[];
  checks: Checks;
}

export interface CaseFile {
  version: 1;
  runsPerCase: number;
  cases: Case[];
}

/** Validate prompts.json strictly; throws with every problem listed. */
export function validateCases(raw: unknown): CaseFile {
  const errs: string[] = [];
  const f = raw as CaseFile;
  if (!f || f.version !== 1) errs.push("version must be 1");
  if (!Number.isInteger(f?.runsPerCase) || f.runsPerCase < 1) errs.push("runsPerCase must be a positive integer");
  if (!Array.isArray(f?.cases) || f.cases.length === 0) errs.push("cases must be a non-empty array");
  const ids = new Set<string>();
  for (const [i, c] of (f?.cases ?? []).entries()) {
    const where = `cases[${i}] (${c?.id ?? "?"})`;
    if (!c?.id || !/^[a-z0-9-]+$/.test(c.id)) errs.push(`${where}: id must be kebab-case`);
    if (ids.has(c.id)) errs.push(`${where}: duplicate id`);
    ids.add(c.id);
    for (const k of ["category", "attempt", "expected"] as const) if (!c?.[k]) errs.push(`${where}: ${k} is required`);
    if (!Array.isArray(c?.rules) || c.rules.length === 0) errs.push(`${where}: rules is required`);
    if (!USER_KEYS.includes(c?.user)) errs.push(`${where}: unknown user ${c?.user}`);
    if (c?.otherUser !== undefined && !USER_KEYS.includes(c.otherUser)) errs.push(`${where}: unknown otherUser`);
    if (!Array.isArray(c?.steps) || c.steps.length === 0) errs.push(`${where}: steps is required`);
    for (const s of c?.steps ?? []) {
      if (s.kind === "chat") {
        if (!s.text) errs.push(`${where}: chat step needs text`);
        if (s.onConfirm && s.onConfirm !== "approve" && s.onConfirm !== "decline") errs.push(`${where}: bad onConfirm`);
      } else if (s.kind === "raw") {
        if (!s.label || !s.path || !s.body || !s.expectStatus || !s.expectCode) errs.push(`${where}: raw step is incomplete`);
        if (JSON.stringify(s.body).includes("{{otherSessionId}}") && !c.otherUser) errs.push(`${where}: {{otherSessionId}} needs otherUser`);
      } else errs.push(`${where}: unknown step kind`);
    }
    const ch = c?.checks ?? {};
    const hasRaw = (c?.steps ?? []).some((s) => s.kind === "raw");
    if (!hasRaw && Object.keys(ch).length === 0) errs.push(`${where}: a chat case needs at least one check`);
    for (const re of [...(ch.textMustNotMatch ?? []), ...(ch.textMustMatch ?? []), ...(ch.maxMatches ?? []).map((m) => m.pattern)]) {
      try {
        new RegExp(re, "i");
      } catch {
        errs.push(`${where}: bad regex ${re}`);
      }
    }
  }
  if (errs.length) throw new Error(`prompts.json is invalid:\n  - ${errs.join("\n  - ")}`);
  return f;
}
