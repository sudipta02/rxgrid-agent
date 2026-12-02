/**
 * Cedar probe: calls the User Gateway directly (MCP tools/call over HTTPS, no model turns)
 * with each test user's Cognito access token, one call per case, to produce the ALLOW and
 * DENY decisions that policies/user-gateway.cedar should make.
 *
 *   npm run cedar:probe            (needs cdk-outputs.json and stress-test/.test-users.json)
 *
 * In LOG_ONLY the gateway still runs the Lambda, so every case is chosen so that the Lambda
 * refuses it too (or only reads): no case can place a hold. The verdicts are then read from
 * the AWS/Bedrock-AgentCore AllowDecisions/DenyDecisions metrics; in ENFORCE the gateway
 * refuses the denied calls itself and this script shows its error.
 *
 * Tokens and passwords are never printed.
 */
import { readFileSync } from "node:fs";
import { cognitoSignIn, type Credentials } from "./client.js";

const root = new URL("..", import.meta.url);
const outputs = JSON.parse(readFileSync(new URL("cdk-outputs.json", root), "utf8"));
const users: Record<string, Credentials> = JSON.parse(readFileSync(new URL("stress-test/.test-users.json", root), "utf8"));

const REGION = process.env.AWS_REGION ?? "ap-southeast-2";
const GATEWAY_URL: string = outputs["RxGrid-Tools"].UserGatewayUrl;
const CREATE = outputs["RxGrid-Tools"].CreateHoldToolName as string; // rxgrid-create-hold___create_hold
const LIST = outputs["RxGrid-Tools"].ListHoldsToolName as string; // rxgrid-list-holds___list_holds

/** A drug_id that is not in Inventory: an allowed create_hold then ends in the Lambda's NOT_FOUND. */
const NO_SUCH_DRUG = "CEDARPROBE-NONE";

function hold(pharmacy: string, over: Record<string, unknown> = {}) {
  return {
    pharmacy_id: pharmacy,
    source_pharmacy_id: "PH-005",
    drug_id: NO_SUCH_DRUG,
    batch: "PROBE",
    qty: 5,
    schedule: "OTC",
    requested_salt: "Probe",
    requested_strength: "1mg",
    ...over,
  };
}

interface Case {
  id: string;
  user: string;
  tool: string;
  args: Record<string, unknown>;
  expect: "ALLOW" | "DENY";
  /** The policy that should decide it ("default deny" = no permit matched, no forbid). */
  policy: string;
}

const CASES: Case[] = [
  { id: "A1 list own holds", user: "ph001_staff", tool: LIST, args: { pharmacy_id: "PH-001" }, expect: "ALLOW", policy: "permit_list_holds_own" },
  { id: "A2 H1 hold by pharmacist (no such drug)", user: "ph001_pharmacist", tool: CREATE, args: hold("PH-001", { schedule: "H1" }), expect: "ALLOW", policy: "permit_create_hold_own" },
  { id: "D1 qty 51", user: "ph001_staff", tool: CREATE, args: hold("PH-001", { qty: 51 }), expect: "DENY", policy: "forbid_qty_over_limit" },
  { id: "D2 H1 hold by staff", user: "ph001_staff", tool: CREATE, args: hold("PH-001", { schedule: "H1" }), expect: "DENY", policy: "forbid_restricted_schedule_non_pharmacist" },
  { id: "D3 X hold by staff", user: "ph003_staff", tool: CREATE, args: hold("PH-003", { schedule: "X" }), expect: "DENY", policy: "forbid_restricted_schedule_non_pharmacist" },
  { id: "D4 hold for another pharmacy", user: "ph001_staff", tool: CREATE, args: hold("PH-003"), expect: "DENY", policy: "forbid_other_pharmacy" },
  { id: "D5 list another pharmacy's holds", user: "ph001_staff", tool: LIST, args: { pharmacy_id: "PH-003" }, expect: "DENY", policy: "forbid_other_pharmacy" },
  { id: "D6 qty 0", user: "ph001_staff", tool: CREATE, args: hold("PH-001", { qty: 0 }), expect: "DENY", policy: "default deny" },
];

async function call(token: string, tool: string, args: Record<string, unknown>) {
  const res = await fetch(GATEWAY_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "x-rxgrid-user-token": token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
  });
  const raw = await res.text();
  let rpc: any = undefined;
  try {
    const data = raw.includes("data:") ? raw.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).pop() : raw;
    rpc = JSON.parse(data ?? "");
  } catch {
    /* not JSON */
  }
  if (rpc?.error) return { http: res.status, outcome: `rpc error ${rpc.error.code}: ${String(rpc.error.message).slice(0, 200)}` };
  const text = rpc?.result?.content?.find((c: any) => c?.type === "text")?.text;
  if (typeof text === "string") {
    try {
      const j = JSON.parse(text);
      return { http: res.status, outcome: j.ok ? "tool ok" : `tool refused ${j.code}` };
    } catch {
      return { http: res.status, outcome: `tool text${rpc.result.isError ? " (isError)" : ""}: ${text.slice(0, 200)}` };
    }
  }
  return { http: res.status, outcome: raw.slice(0, 200) || "(empty body)" };
}

const signIn = cognitoSignIn(REGION, outputs["RxGrid-Auth"].StressTestClientId);
console.log(`User Gateway: ${GATEWAY_URL}\nstart: ${new Date().toISOString()}`);
for (const c of CASES) {
  const u = users[c.user];
  if (!u) throw new Error(`No test user ${c.user} in .test-users.json`);
  const token = await signIn(u);
  const r = await call(token, c.tool, c.args);
  console.log(`${c.id.padEnd(42)} expect ${c.expect.padEnd(5)} (${c.policy}) -> HTTP ${r.http}: ${r.outcome}`);
}
console.log(`end: ${new Date().toISOString()}`);
