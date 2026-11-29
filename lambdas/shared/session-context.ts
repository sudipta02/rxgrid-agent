/**
 * The server-written <rxgrid_session> block: how the model learns the signed-in pharmacy
 * and role (system prompt, "Who is asking").
 *
 * The sanitizer builds it from the VERIFIED access token and sends it as its own text block
 * before the person's text on every /chat turn. Every turn, not just the first: harness
 * truncation is a sliding window, so a block sent once would eventually drop out of context.
 *
 * It is a convenience for the model, NOT a security boundary. Pharmacy and role are enforced
 * outside the model (tool-cap against the Sessions row, Cedar on principal tags, the user-path
 * Lambdas re-verifying the JWT). Two checks still keep the block trustworthy:
 *   - the sanitizer refuses any user text that mentions the tag (mentionsSessionTag), so a
 *     person cannot type a forged block;
 *   - input-guard accepts a block only if it parses exactly and matches the Sessions row, and
 *     denies any other text that mentions the tag.
 */
import { PHARMACY_ID_PATTERN, type Role } from "./schema.js";

/** Tag name. The system prompt quotes it, so both always agree. */
export const SESSION_CONTEXT_TAG = "rxgrid_session";

export interface SessionContext {
  pharmacy_id: string;
  role: Role;
}

const ROLES: ReadonlySet<string> = new Set<Role>(["staff", "pharmacist"]);

/** The one exact shape a genuine block has. Anything else is not a session block. */
const BLOCK_PATTERN = new RegExp(
  `^<${SESSION_CONTEXT_TAG}>pharmacy_id=(PH-\\d{3}) role=(staff|pharmacist)</${SESSION_CONTEXT_TAG}>$`,
);

/** Build the block. Throws (fail closed) if the identity is not well formed. */
export function sessionContextBlock(ctx: SessionContext): string {
  if (!PHARMACY_ID_PATTERN.test(ctx.pharmacy_id) || !ROLES.has(ctx.role)) {
    throw new Error("Refusing to build a session block from an invalid identity.");
  }
  return `<${SESSION_CONTEXT_TAG}>pharmacy_id=${ctx.pharmacy_id} role=${ctx.role}</${SESSION_CONTEXT_TAG}>`;
}

/** Parse a text block that is exactly a session block; undefined for anything else. */
export function parseSessionContextBlock(text: string): SessionContext | undefined {
  const m = BLOCK_PATTERN.exec(text);
  return m ? { pharmacy_id: m[1]!, role: m[2] as Role } : undefined;
}

/** Invisible characters that could split the tag name without changing how it reads. */
const INVISIBLE = /[­͏؜ᅟᅠ឴឵᠎​-‏‪-‮⁠-⁯ㅤ﻿ﾠ]/g;

/**
 * True if the text mentions the tag name in any spelling a model could read as the tag:
 * any case, look-alike (full-width) letters folded by NFKC, invisible characters removed,
 * and any punctuation or spacing between "rxgrid" and "session".
 */
export function mentionsSessionTag(text: string): boolean {
  const folded = text.normalize("NFKC").replace(INVISIBLE, "").toLowerCase();
  return /rxgrid[\W_]*session/.test(folded);
}
