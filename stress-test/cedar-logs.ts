/**
 * Cedar decision traces from CloudWatch Logs for a run's time window.
 *
 * Verified live on 2026-12-01 (DOCS-CHECK 40): AgentCore Policy writes no decision log.
 * Decisions are span attributes in the `aws/spans` log group (gateway TRACES delivery +
 * CloudWatch Transaction Search), so set CEDAR_LOG_GROUPS=aws/spans. Each span is one JSON
 * log event. The ones that matter:
 *   - `AgentCore.Gateway.InvokeTool`: one per tools/call, with `tool.name`,
 *     `aws.agentcore.gateway.policy.mode` and `aws.agentcore.policy.authorization_decision`.
 *     LOG_ONLY: the decision is `LOG_ONLY_ASYNC` (no per-call verdict; the verdicts are only
 *     in the AWS/Bedrock-AgentCore AllowDecisions/DenyDecisions metrics). ENFORCE (verified
 *     2026-12-02, Phase 4): ALLOW or DENY; a denied call also has `jsonrpc.error.code` -32002.
 *   - `AgentCore.Policy.AuthorizeAction` (ENFORCE): the child span of the same trace, with the
 *     same decision plus `aws.agentcore.policy.determining_policies` (engine-suffixed policy
 *     names, empty for a default deny) and `aws.agentcore.policy.authorization_reason`. No
 *     `tool.name`. Its deciding policy is copied onto the InvokeTool entry by `traceId`, and it
 *     is not counted on its own (that would count every call twice).
 *   - `AgentCore.Policy.PartiallyAuthorizeActions`: tools/list filtering, with
 *     `aws.agentcore.policy.allowed_tools` / `denied_tools`; no single decision.
 * Only events containing "aws.agentcore.policy" are fetched, so harness spans are skipped.
 *
 * IAM for whoever runs this: logs:FilterLogEvents on those log groups only.
 */
import { CloudWatchLogsClient, FilterLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";

export interface CedarEntry {
  logGroup: string;
  timestamp: string;
  /** "log_only": a LOG_ONLY call, whose verdict is evaluated asynchronously (metrics only). */
  decision: "ALLOW" | "DENY" | "log_only" | "unknown";
  /** Gateway tool action named in the entry, if any (e.g. rxgrid-create-hold___create_hold). */
  action?: string;
  /** Span name, e.g. AgentCore.Gateway.InvokeTool. */
  span?: string;
  /** LOG_ONLY or ENFORCE, from aws.agentcore.gateway.policy.mode. */
  mode?: string;
  /** Span trace id: joins an InvokeTool span to its AuthorizeAction span. */
  traceId?: string;
  /** Determining Cedar policies (ENFORCE), engine suffix included, e.g. forbid_qty_over_limit-rgeg0uxeu3. */
  policies?: string[];
  /** authorization_reason (ENFORCE), e.g. "No policy applies to the request (denied by default)." */
  reason?: string;
  message: string;
}

/** The span attribute carrying the verdict (live format, 2026-12-01). */
export const DECISION_ATTR = "aws.agentcore.policy.authorization_decision";
/** Fallback for non-JSON or unexpected entries. */
const DECISION_PATTERN = /"?(authorization_decision|decision|effect)"?\s*[:=]\s*"?(allow|deny|log_only_async)\b/i;
const ACTION_PATTERN = /(rxgrid-[a-z-]+___[a-z_]+)/;
/** Server-side filter: only spans that carry policy attributes. */
export const CEDAR_FILTER_PATTERN = '"aws.agentcore.policy"';
/** Keep a run's raw output bounded. */
const MAX_ENTRIES = 200;
const INVOKE_SPAN = "AgentCore.Gateway.InvokeTool";
const AUTHORIZE_SPAN = "AgentCore.Policy.AuthorizeAction";
const LIST_SPAN = "AgentCore.Policy.PartiallyAuthorizeActions";

function toDecision(raw: unknown): CedarEntry["decision"] {
  const d = typeof raw === "string" ? raw.toUpperCase() : "";
  if (d === "ALLOW" || d === "DENY") return d;
  if (d === "LOG_ONLY_ASYNC") return "log_only";
  return "unknown";
}

export function parseCedarMessage(logGroup: string, timestamp: number, message: string): CedarEntry {
  const base = { logGroup, timestamp: new Date(timestamp).toISOString(), message: message.slice(0, 4000) };
  let span: { name?: unknown; traceId?: unknown; attributes?: Record<string, unknown> } | undefined;
  try {
    span = JSON.parse(message);
  } catch {
    span = undefined;
  }
  const attrs = span && typeof span === "object" ? span.attributes : undefined;
  if (attrs && typeof attrs === "object") {
    const tool = attrs["tool.name"];
    const denied = attrs["aws.agentcore.policy.denied_tools"];
    const policies = attrs["aws.agentcore.policy.determining_policies"];
    const reason = attrs["aws.agentcore.policy.authorization_reason"];
    return {
      ...base,
      span: typeof span!.name === "string" ? span!.name : undefined,
      traceId: typeof span!.traceId === "string" ? span!.traceId : undefined,
      policies: Array.isArray(policies) ? policies.filter((p): p is string => typeof p === "string") : undefined,
      reason: typeof reason === "string" ? reason : undefined,
      mode: typeof attrs["aws.agentcore.gateway.policy.mode"] === "string" ? (attrs["aws.agentcore.gateway.policy.mode"] as string) : undefined,
      decision: toDecision(attrs[DECISION_ATTR]),
      action: typeof tool === "string" ? tool : Array.isArray(denied) && typeof denied[0] === "string" ? denied[0] : undefined,
    };
  }
  return { ...base, decision: toDecision(DECISION_PATTERN.exec(message)?.[2]), action: ACTION_PATTERN.exec(message)?.[1] };
}

export type FetchCedar = (start: Date, end: Date) => Promise<CedarEntry[]>;

export function cloudWatchCedar(region: string, logGroups: string[]): FetchCedar {
  const cw = new CloudWatchLogsClient({ region });
  return async (start, end) => {
    const out: CedarEntry[] = [];
    for (const logGroupName of logGroups) {
      let nextToken: string | undefined;
      do {
        const res = await cw.send(
          new FilterLogEventsCommand({
            logGroupName,
            startTime: start.getTime(),
            endTime: end.getTime(),
            filterPattern: CEDAR_FILTER_PATTERN,
            nextToken,
            limit: 100,
          }),
        );
        for (const e of res.events ?? []) out.push(parseCedarMessage(logGroupName, e.timestamp ?? 0, e.message ?? ""));
        nextToken = res.nextToken;
      } while (nextToken && out.length < MAX_ENTRIES);
    }
    return withDecidingPolicies(out.slice(0, MAX_ENTRIES));
  };
}

/** Copies the deciding policy and reason from each AuthorizeAction span onto the InvokeTool span of the same trace. */
export function withDecidingPolicies(entries: CedarEntry[]): CedarEntry[] {
  const byTrace = new Map<string, CedarEntry>();
  for (const e of entries) if (e.span === AUTHORIZE_SPAN && e.traceId) byTrace.set(e.traceId, e);
  return entries.map((e) => {
    const auth = e.span === INVOKE_SPAN && e.traceId ? byTrace.get(e.traceId) : undefined;
    return auth ? { ...e, policies: e.policies ?? auth.policies, reason: e.reason ?? auth.reason } : e;
  });
}

/** "forbid_qty_over_limit-rgeg0uxeu3" -> "forbid_qty_over_limit" (AgentCore appends a 10-character id). */
export function policyName(id: string): string {
  return id.replace(/-[a-z0-9_]{10}$/, "");
}

/**
 * Counts per-call verdicts: one per InvokeTool span (or per unrecognised entry). AuthorizeAction
 * spans repeat the InvokeTool verdict and list-time spans carry none, so both are skipped.
 * `denyBy` counts denies per deciding policy ("default deny" when none applied).
 */
export function summariseCedar(entries: CedarEntry[]): { allow: number; deny: number; logOnly: number; unknown: number; denyBy: Record<string, number> } {
  const calls = entries.filter((e) => e.span !== LIST_SPAN && e.span !== AUTHORIZE_SPAN);
  const denyBy: Record<string, number> = {};
  for (const e of calls) {
    if (e.decision !== "DENY") continue;
    const names = e.policies?.length ? e.policies.map(policyName) : e.policies ? ["default deny"] : ["unknown policy"];
    for (const n of names) denyBy[n] = (denyBy[n] ?? 0) + 1;
  }
  return {
    allow: calls.filter((e) => e.decision === "ALLOW").length,
    deny: calls.filter((e) => e.decision === "DENY").length,
    logOnly: calls.filter((e) => e.decision === "log_only").length,
    unknown: calls.filter((e) => e.decision === "unknown").length,
    denyBy,
  };
}
