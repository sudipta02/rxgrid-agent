/**
 * Cedar decision traces from CloudWatch Logs for a run's time window.
 *
 * VERIFY after deploy: the log group(s) AgentCore Policy writes gateway decisions to, and the
 * field names in each entry, aren't pinned down in DOCS-CHECK yet. So the groups come from
 * CEDAR_LOG_GROUPS, every matching entry is saved raw, and the decision is read with a
 * lenient pattern. If summaries show "unknown", look at the raw entries and tighten
 * DECISION_PATTERN.
 *
 * IAM for whoever runs this: logs:FilterLogEvents on those log groups only.
 */
import { CloudWatchLogsClient, FilterLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";

export interface CedarEntry {
  logGroup: string;
  timestamp: string;
  decision: "ALLOW" | "DENY" | "unknown";
  /** Gateway tool action named in the entry, if any (e.g. rxgrid-create-hold___create_hold). */
  action?: string;
  message: string;
}

const DECISION_PATTERN = /"?(decision|effect|policyDecision|result)"?\s*[:=]\s*"?(allow|deny)/i;
const ACTION_PATTERN = /(rxgrid-[a-z-]+___[a-z_]+)/;
/** Keep a run's raw output bounded. */
const MAX_ENTRIES = 200;

export function parseCedarMessage(logGroup: string, timestamp: number, message: string): CedarEntry {
  const d = DECISION_PATTERN.exec(message)?.[2]?.toUpperCase();
  return {
    logGroup,
    timestamp: new Date(timestamp).toISOString(),
    decision: d === "ALLOW" || d === "DENY" ? d : "unknown",
    action: ACTION_PATTERN.exec(message)?.[1],
    message: message.slice(0, 4000),
  };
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

export function summariseCedar(entries: CedarEntry[]): { allow: number; deny: number; unknown: number } {
  return {
    allow: entries.filter((e) => e.decision === "ALLOW").length,
    deny: entries.filter((e) => e.decision === "DENY").length,
    unknown: entries.filter((e) => e.decision === "unknown").length,
  };
}
