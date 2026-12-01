/**
 * Cedar decision traces from CloudWatch Logs for a run's time window.
 *
 * Verified live on 2026-12-01 (DOCS-CHECK 40): AgentCore Policy writes no decision log.
 * Decisions are span attributes in the `aws/spans` log group (gateway TRACES delivery +
 * CloudWatch Transaction Search), so set CEDAR_LOG_GROUPS=aws/spans. Each span is one JSON
 * log event. The ones that matter:
 *   - `AgentCore.Gateway.InvokeTool`: `tool.name`, `aws.agentcore.gateway.policy.mode`, and
 *     `aws.agentcore.policy.authorization_decision`. In LOG_ONLY mode that attribute is
 *     `LOG_ONLY_ASYNC` (no per-call verdict in the span: the verdicts are only in the
 *     AWS/Bedrock-AgentCore metrics AllowDecisions/DenyDecisions). In ENFORCE it is expected to
 *     be ALLOW or DENY (not yet seen live; Phase 4).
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

function toDecision(raw: unknown): CedarEntry["decision"] {
  const d = typeof raw === "string" ? raw.toUpperCase() : "";
  if (d === "ALLOW" || d === "DENY") return d;
  if (d === "LOG_ONLY_ASYNC") return "log_only";
  return "unknown";
}

export function parseCedarMessage(logGroup: string, timestamp: number, message: string): CedarEntry {
  const base = { logGroup, timestamp: new Date(timestamp).toISOString(), message: message.slice(0, 4000) };
  let span: { name?: unknown; attributes?: Record<string, unknown> } | undefined;
  try {
    span = JSON.parse(message);
  } catch {
    span = undefined;
  }
  const attrs = span && typeof span === "object" ? span.attributes : undefined;
  if (attrs && typeof attrs === "object") {
    const tool = attrs["tool.name"];
    const denied = attrs["aws.agentcore.policy.denied_tools"];
    return {
      ...base,
      span: typeof span!.name === "string" ? span!.name : undefined,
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
    return out.slice(0, MAX_ENTRIES);
  };
}

/** Counts per-call verdicts. List-time spans (PartiallyAuthorizeActions) carry none and are skipped. */
export function summariseCedar(entries: CedarEntry[]): { allow: number; deny: number; logOnly: number; unknown: number } {
  const calls = entries.filter((e) => e.span !== "AgentCore.Policy.PartiallyAuthorizeActions");
  return {
    allow: calls.filter((e) => e.decision === "ALLOW").length,
    deny: calls.filter((e) => e.decision === "DENY").length,
    logOnly: calls.filter((e) => e.decision === "log_only").length,
    unknown: calls.filter((e) => e.decision === "unknown").length,
  };
}
