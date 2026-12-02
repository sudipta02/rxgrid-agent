/**
 * Lambda entry point for search_inventory (Agent Gateway target).
 * IAM: dynamodb:Query on the two Inventory index ARNs only (no base table, no Scan).
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { TABLES, INDEXES, MAX_SEARCH_RESULTS } from "../shared/schema.js";
import { ToolError, fail, toolName, type GatewayContext } from "../shared/gateway.js";
import { searchInventory, type IndexRow, type QueryIndex, type SearchInput } from "./core.js";

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const query: QueryIndex = async (index, pk, skFrom) => {
  const pkName = index === INDEXES.inventoryBySalt ? "salt_norm" : "brand_family";
  const res = await doc.send(
    new QueryCommand({
      TableName: TABLES.inventory,
      IndexName: index,
      KeyConditionExpression: "#pk = :pk AND #sk >= :from",
      ExpressionAttributeNames: { "#pk": pkName, "#sk": "expiry_pharmacy" },
      ExpressionAttributeValues: { ":pk": pk, ":from": skFrom },
      // Read a little more than we return, so `truncated` can be reported honestly.
      Limit: MAX_SEARCH_RESULTS * 3,
    }),
  );
  return (res.Items ?? []) as IndexRow[];
};

export const handler = async (event: SearchInput, context: GatewayContext) => {
  const name = toolName(context);
  if (name && name !== "search_inventory") return fail("UNKNOWN_TOOL", `This target does not serve ${name}.`);
  // Search arguments only: drug names and numbers, no caller identity or token (BREAKS 2026-12-02 R2).
  const clip = (v: unknown) => (typeof v === "string" ? v.slice(0, 60) : v);
  console.log(JSON.stringify({ msg: "search_inventory", drug: clip(event?.drug), strength: clip(event?.strength), min_qty: event?.min_qty }));
  try {
    const out = await searchInventory(event, query);
    console.log(JSON.stringify({ msg: "search_inventory_result", ambiguous: out.ambiguous, rows: out.ambiguous ? 0 : out.results.length }));
    return out;
  } catch (e) {
    if (e instanceof ToolError) return fail(e.code, e.message, e.extra);
    console.error(e);
    return fail("INTERNAL", "Search failed. Try again or ask a pharmacist.");
  }
};
