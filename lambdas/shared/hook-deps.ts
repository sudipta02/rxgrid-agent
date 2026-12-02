/**
 * AWS-backed implementations of the hook dependencies (Sessions lookup; ApplyGuardrail lives in guardrail.ts).
 * Kept apart from hooks.ts so the pure hook logic and its tests never load the SDK.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { PHARMACY_ID_PATTERN, TABLES, type SessionItem } from "./schema.js";
import type { GetSession } from "./hooks.js";
import type { RecordOverLimit } from "./over-limit.js";

export const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));

/** Fails closed: a malformed or expired row is treated as no session. */
export const getSession: GetSession = async (sessionId) => {
  if (!sessionId) return undefined;
  const res = await doc.send(new GetCommand({ TableName: TABLES.sessions, Key: { session_id: sessionId } }));
  const item = res.Item as SessionItem | undefined;
  if (!item || item.revoked) return undefined;
  if (typeof item.ttl === "number" && item.ttl * 1000 < Date.now()) return undefined;
  if (!PHARMACY_ID_PATTERN.test(String(item.pharmacy_id))) return undefined;
  if (item.role !== "staff" && item.role !== "pharmacist") return undefined;
  const identity = { pharmacy_id: item.pharmacy_id, role: item.role, sub: String(item.sub) };
  // Any value that is present but not a usable number still means "asked for too much".
  if (item.over_limit_qty !== undefined) {
    const q = Number(item.over_limit_qty);
    return { ...identity, over_limit_qty: Number.isFinite(q) && q > 0 ? q : Number.MAX_SAFE_INTEGER };
  }
  return identity;
};

/**
 * Rule E4: record the over-limit quantity on the session row, keeping the largest. Only
 * updates an existing row, and only session_id/over_limit_qty (the IAM statement allows no
 * other attribute). A failed condition means a larger value is already stored, or the row is
 * gone (then getSession denies anyway). Any other error throws, so failureMode denies.
 */
export const recordOverLimit: RecordOverLimit = async (sessionId, qty) => {
  try {
    await doc.send(
      new UpdateCommand({
        TableName: TABLES.sessions,
        Key: { session_id: sessionId },
        UpdateExpression: "SET over_limit_qty = :q",
        ConditionExpression: "attribute_exists(session_id) AND (attribute_not_exists(over_limit_qty) OR over_limit_qty < :q)",
        ExpressionAttributeValues: { ":q": qty },
        ReturnValues: "NONE",
      }),
    );
  } catch (e) {
    if ((e as { name?: string })?.name === "ConditionalCheckFailedException") return;
    throw e;
  }
};

export { guardrailChecker } from "./guardrail.js";

export function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} must be set`);
  return v;
}
