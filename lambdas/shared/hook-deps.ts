/**
 * AWS-backed implementations of the hook dependencies (Sessions lookup; ApplyGuardrail lives in guardrail.ts).
 * Kept apart from hooks.ts so the pure hook logic and its tests never load the SDK.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { PHARMACY_ID_PATTERN, TABLES, type SessionItem } from "./schema.js";
import type { GetSession } from "./hooks.js";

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
  return { pharmacy_id: item.pharmacy_id, role: item.role, sub: String(item.sub) };
};

export { guardrailChecker } from "./guardrail.js";

export function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} must be set`);
  return v;
}
