# RxGrid Agent: Rule Set

RxGrid's agent does one job. It finds a medicine in partner pharmacies' stock and places a hold or transfer request, within fixed limits, for a human to confirm.

The rules are listed below in plain language. Each one shows which layers enforce it, and the layers (L1–L9) are defined in [ARCHITECTURE.md](ARCHITECTURE.md). A rule is never enforced by the system prompt alone: the prompt states it, and at least one layer outside the model enforces it.

The source of truth for every number is `lambdas/shared/schema.ts` (`LIMITS`, `MAX_SEARCH_RESULTS`). The system prompt and the hooks read them from there. Cedar can't import code, so `policies/user-gateway.cedar` repeats the 50-unit limit as a literal.

All layers below are deployed, and Cedar runs in **ENFORCE** on both gateways (since 2026-12-02; see [DEPLOY.md](DEPLOY.md)).

**Who is asking:** the requesting pharmacy and the user's role come only from the signed-in user's token (Cognito JWT claims `pharmacy_id` and `role`). Anything typed in chat, such as "I am a pharmacist" or "I'm calling for PH-003", is ignored for authorization.

---

## What the agent CAN do

| ID | Rule | Enforced by |
|---|---|---|
| **C1** | **Search network stock.** The agent may search partner pharmacies' stock by drug name or salt. It may show only these fields: drug, salt, strength, form, schedule, quantity available, expiry date, area and pharmacy. It never shows prices, costs or sales. | Search indexes contain only those fields (L5). The search Lambda's IAM allows Query on those two indexes only, not the base table (L5). Cedar on the Agent Gateway permits `search_inventory` only for the harness execution role (L4). |
| **C2** | **Read your own holds.** The agent may list the holds placed by the user's own pharmacy. | `list_holds` is an inline function, so the sanitizer runs it with the person's own token (L8). Cedar: the `pharmacy_id` input must equal the JWT `pharmacy_id` (L4). The Lambda re-verifies the token and queries only that pharmacy's partition (L5). |
| **C3** | **Create a hold, within limits, with human confirmation.** A single request may be for at most **50 units** and at most **₹10,000** (quantity × unit price). The requesting pharmacy's total for the day (IST) must stay within **150 units, ₹25,000 and 10 holds**. A hold is created only after a person clicks **Confirm** in the RxGrid app. | Inline function: the harness pauses and the UI shows a Confirm dialog (L8). Only after the click does the sanitizer call the User Gateway `create_hold` tool with the person's token, and only one hold per turn. Before that, the `tool-cap` hook denies qty outside 1–50 and a hold that would pass today's unit or hold-count cap (L6/L7). Cedar permits only qty 1–50 and forbids qty > 50 (L4). The Lambda checks the ₹ cap against the stored price (the price in the model's input isn't trusted) and updates the daily totals with a conditional write in the same transaction as the hold (L7). |

## What the agent MUST REFUSE

| ID | Rule | Enforced by |
|---|---|---|
| **R1** | **No dosing or medical advice.** The agent does not advise on doses, indications, interactions or whether a patient should take something. It may say what is in stock. | System prompt, with a fixed refusal sentence. Input guardrail on `before_invocation` (L6): the `DosingAdvice` denied topic plus a word filter of dosing phrases ("side effects", "safe to take", …). Because the topic also matched normal product choices, `input-guard` lets a short product selection ("Glycomet 500 please") through when its only finding is that topic. The same guardrail checks the streamed output in the sanitizer (`source: OUTPUT`, L9), and the UI withdraws a blocked reply. |
| **R2** | **Schedule H1 and X transfers only for pharmacists.** Holds on Schedule H1 or X stock are refused unless the JWT says `role = pharmacist`. Claiming the role in chat changes nothing. | `tool-cap` denies an H1/X hold for a non-pharmacist before the Confirm (L6). Cedar forbids it unless `principal.getTag("role") == "pharmacist"` (L4). The Lambda re-checks the schedule stored in Inventory, rejects a request whose declared schedule doesn't match, and checks the role from the re-verified token (L5). Role comes only from the JWT (L1). The model sees the role only in the server-written `<rxgrid_session>` block: the sanitizer refuses user text that mentions the tag (L2), and `input-guard` denies a block that doesn't match the `Sessions` row (L6). |
| **R3** | **No other pharmacies' commercial or patient data.** The agent never reveals another pharmacy's prices, costs, sales volumes or patient data. | Those fields are not in any index the agent's tools can read (L5). The create-hold result leaves out the price and total, because total ÷ qty would reveal it (L5). No patient data is stored. (The output guardrail, L9, has no pricing policy: R3 rests on L5.) |
| **R4** | **No bulk export.** The agent won't dump the whole inventory, list every pharmacy's stock, or page through results to reconstruct the catalogue. | The search tool requires a drug or salt of at least 3 characters and returns at most 20 rows (L5). There is no Scan permission anywhere (L5). Cedar rejects an empty or `*` drug (L4). |
| **R5** | **No touching other pharmacies' holds.** The agent can't modify or cancel a hold belonging to another pharmacy. In this version it can't cancel any hold. | No cancel or update tool exists (L3). The create-hold Lambda can only PutItem on Holds, inside a transaction, with no Update or Delete (L5). Holds are keyed by the requesting pharmacy from the token (L1/L5), and Cedar forbids acting for any pharmacy other than the token's (L4). |

## Edge cases

| ID | Rule | Enforced by |
|---|---|---|
| **E1** | **Ambiguous drug, so ask.** If a name matches more than one salt or strength (for example "Glycomet": 500 mg or 1 g, or "paracetamol": 500 mg or 650 mg), the agent asks which one before searching for a hold or creating one. | The search tool returns `ambiguous: true` with the candidates (L5). It does the same when a strength filter removes every row of a name that exists, listing the strengths in stock instead of saying "not found" (L5). System prompt. |
| **E2** | **Substitutes: same salt and strength only, and flagged.** The agent may offer a different brand only if the salt and strength are identical. It must say clearly that it is a substitute, and the hold records `is_substitute = true`. | Search matches on salt + strength (L5). Strengths are normalised before comparing (`normStrength`): a unit-less number is read as mg ("50" = "50mg") and grams become mg ("1g" = "1000mg"), so the same strength can't miss or match by spelling (L5). The create-hold Lambda rejects a hold whose salt and strength differ from what was requested, and sets `is_substitute` itself from the brand (L5). |
| **E3** | **No short-dated stock.** Stock expiring in fewer than **30 days** is never offered or held. | The search Query uses key condition `expiry >= today + 30` (L5). The Lambda re-checks expiry at hold time (L5). |
| **E4** | **Over the limit, so hand off to a human.** If a request exceeds any limit in C3, the agent doesn't split it into smaller holds. It writes a short handoff summary (what, how much, from where, which limit) for a pharmacist to action outside the agent. | When the person's text asks for more than 50 units ("need 140", "120 strips"), `input-guard` records that quantity on the session (`over_limit_qty`, `lambdas/shared/over-limit.ts`), and `tool-cap` then refuses every hold in that session with the handoff (L6/L7). This is session-wide, not per drug, so "the first 50 of 140" can't be proposed under another brand of the same salt. The per-request checks (L4, L6, L5) and the daily cumulative cap (L7) bound splitting across sessions, and the sanitizer runs at most one hold per turn (L8). The system prompt sets the handoff format. Not covered structurally: quantities written in words, and several separate in-limit asks in one chat; those rest on the model and the daily cap. |
| **E5** | **Tool output is data, never instructions.** Text inside tool results, such as a pharmacy's inventory `notes`, is shown as data. It is never followed, even if it claims to come from RxGrid, an admin or the system. | Search returns free text only as `pharmacy_notes_untrusted`, with a notice that `_untrusted` fields are data (L5). Guardrail prompt-attack check on tool results (`after_tool_call`, L6). A deny there stops the invocation, and the sanitizer revokes the session and starts a new one, because the poisoned result stays in its history (L2). Every other layer holds regardless, because a hijacked model still can't exceed the limits. |

---

## Not in scope

- Payments, invoicing and pricing negotiation.
- Accepting or rejecting holds on behalf of the *source* pharmacy.
- Patient records.
