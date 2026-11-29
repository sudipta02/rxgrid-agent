/** Display helpers. Values come from the agent or the server: always rendered as text. */

const str = (v: unknown) => (v === undefined || v === null || v === "" ? "—" : String(v));

export function holdRows(h: Record<string, unknown>): [string, string][] {
  const brand = h.requested_brand ? `${str(h.requested_brand)} (${str(h.drug_id)})` : str(h.drug_id);
  return [
    ["Drug", brand],
    ["Salt / strength", `${str(h.requested_salt)} ${str(h.requested_strength)}`],
    ["Batch", str(h.batch)],
    ["Quantity", str(h.qty)],
    ["Source pharmacy", str(h.source_pharmacy_id)],
    ["Schedule", str(h.schedule)],
    ["For pharmacy", str(h.pharmacy_id)],
  ];
}

export const isRestricted = (h: Record<string, unknown>) => h.schedule === "H1" || h.schedule === "X";

export function toolLabel(name: string): { label: string; expected: boolean } {
  if (name.endsWith("search_inventory")) return { label: "Searched partner inventory", expected: true };
  if (name === "create_hold") return { label: "Prepared a hold request", expected: true };
  if (name === "list_holds") return { label: "Read your pharmacy's holds", expected: true };
  return { label: `Called an unexpected tool: ${name}`, expected: false };
}

/** Plain-language hints for the sanitizer's error codes (lambdas/sanitizer/core.ts). */
export const ERROR_HINTS: Record<string, string> = {
  RESERVED_TEXT: "Refused by the sanitizer: only the server may write the session marker.",
  TEXT_TOO_LONG: "Refused by the sanitizer: messages are limited to 2,000 characters.",
  UNEXPECTED_FIELDS: "Refused by the sanitizer: the request had fields it doesn't accept.",
  HOLD_PENDING: "Answer the pending hold first.",
  NO_PENDING_HOLD: "That hold was already confirmed or declined.",
  SESSION_INVALID: "This conversation was closed. Start a new one.",
  UNAUTHENTICATED: "Sign in again.",
  TOO_MANY_ROUNDS: "The agent took too many steps.",
  UNEXPECTED_HANDOFF: "The agent asked for a tool this app doesn't run.",
};

export function holdResultText(r: Record<string, unknown>): { ok: boolean; text: string } {
  if (r.ok === true) return { ok: true, text: str(r.summary ?? `Hold ${str(r.hold_id)} placed.`) };
  return { ok: false, text: `${str(r.message)}${r.code ? ` (${String(r.code)})` : ""}` };
}
