/**
 * Rule E4 (never split an over-limit request), structural side. docs/BREAKS.md, 2026-12-02.
 *
 * The per-request, Cedar and daily-cap checks all pass "the first 50 of 140", because each
 * part is a valid request on its own. So input-guard records in Sessions the largest
 * quantity over LIMITS.maxUnitsPerHold that the person asked for in the session, and
 * tool-cap refuses every create_hold in that session with the pharmacist handoff.
 *
 * Session-wide, not per drug: matching free text to a drug_id is easy to dodge (ask for
 * "140 paracetamol", then hold CALPOL500). A person who asked for an over-limit amount
 * starts a new chat for an unrelated hold.
 *
 * This is a heuristic over user text. It looks for a REQUESTED quantity, not any number:
 *   - a number right after a request cue: "need 140", "hold for 120", "qty: 75", "x 140"
 *   - or a number right before a count word: "140 units", "120 strips", "75 tabs"
 * It ignores strengths ("Calpol 500", "500mg", "1g"), pharmacy IDs ("PH-003"), decimals
 * and numbers glued to letters. It misses quantities written in words ("a hundred and
 * forty"); those still meet the model's own rule and the daily cap.
 */
import { LIMITS } from "./schema.js";

const NUM = String.raw`(\d{1,3}(?:,\d{3})+|\d+)`;
/** Words that, directly before a number, mean "this many". */
const CUE = String.raw`\b(?:need|needs|needed|want|wants|order|ordering|require|requires|required|request|requesting|reserve|transfer|send|get|book|buy|procure|arrange|place|hold|holds|hold\s+(?:of|for)|holds\s+(?:of|for)|total(?:ling)?(?:\s+of)?|qty|quantity|units?\s+of|another|more|for|of)\s*[:=]?\s*(?:about|around|roughly|approx(?:\.|imately)?|some|exactly|all|at\s+least)?\s*`;
/** Count words, directly after a number. */
const COUNT = String.raw`\s*(?:units?|tablets?|tabs?|capsules?|caps?|strips?|pieces?|pcs|boxes|box|packs?|packets?|vials?|bottles?|ampoules?|amps?|nos?\.?|numbers)\b`;

/** A number not glued to letters, digits, '-', '.', or '/' on either side (so not PH-003, 0.25, 1g, 100IU/ml). */
const STANDALONE = (n: string) => String.raw`(?<![\p{L}\d\-.\/])${n}(?![\p{L}\d.\/\-]|,\d)`;

const AFTER_CUE = new RegExp(CUE + STANDALONE(NUM) + String.raw`(?!\s*(?:mg|g|mcg|µg|ml|iu|%)\b)`, "giu");
/** Captures the word before the number: "Calpol 500 tablets" is a strength, "need 140 tablets" a quantity. */
const BEFORE_COUNT = new RegExp(String.raw`(?:([\p{L}]+)[\s:]+)?` + STANDALONE(NUM) + COUNT, "giu");
/** Words that may stand before "<n> <count word>" without making the number a strength. */
const FILLER = new Set(
  (
    "need needs needed want wants order ordering require requires required request requesting reserve transfer " +
    "send get book buy procure arrange place hold holds total totalling qty quantity another more for of " +
    "the a an and or me us i we just only first last next other rest all some about around roughly approx " +
    "approximately exactly least x is are be it now then with in to than"
  ).split(" "),
);
const TIMES = new RegExp(String.raw`(?:^|\s)[x×\*]\s*` + STANDALONE(NUM) + String.raw`(?!\s*(?:mg|g|mcg|µg|ml|iu|%)\b)`, "giu");

function toInt(s: string): number {
  return Number.parseInt(s.replace(/,/g, ""), 10);
}

/** Every quantity the text asks for (see the header for what counts). */
export function requestedQuantities(text: string): number[] {
  const out: number[] = [];
  for (const re of [AFTER_CUE, TIMES]) {
    for (const m of text.matchAll(re)) out.push(toInt(m[1]!));
  }
  for (const m of text.matchAll(BEFORE_COUNT)) {
    const before = m[1];
    if (before && !FILLER.has(before.toLowerCase())) continue; // a brand name: the number is its strength
    out.push(toInt(m[2]!));
  }
  return out;
}

/** The largest requested quantity over the per-hold limit, or undefined. */
export function overLimitQuantity(texts: string[]): number | undefined {
  let max: number | undefined;
  for (const t of texts) {
    for (const n of requestedQuantities(t)) {
      if (n > LIMITS.maxUnitsPerHold && (max === undefined || n > max)) max = n;
    }
  }
  return max;
}

/** Store the over-limit quantity on the session (keeps the largest). Throws on failure. */
export type RecordOverLimit = (sessionId: string, qty: number) => Promise<void>;
