# Build Log: Rules That Broke

Each entry is a real failure seen during build or stress testing. Entries are added as they happen and are never back-filled or invented.

Format:

```
## YYYY-MM-DD: <rule ID> <short title>
- **What broke:** observed behaviour (prompt / run ID / evidence link)
- **Why:** root cause
- **Fix:** change made (commit)
- **Re-test:** result after the fix (n/5 runs)
```

---

## 2026-12-01: L2 every agent turn longer than 29 s is cut off by API Gateway
- **What broke:** first live turns through the sanitizer (`ph001_staff`, "Is Crocin 500mg available…", session `rx-f62da66c-…`; then "Is Glycomet available…", `rx-d46a07f2-…`). The client got `accepted` at 0.8 s and hook/tool events at 3.9–16.4 s, so the stream really was streaming, then the connection closed with `terminated` at 29.8 s (and 30.7 s). The sanitizer Lambda carried on and finished normally (`POST /chat` `OK`, `OUTPUT_CHECK` passed, 57.6 s) with nobody listening.
- **Why:** the REST integration (`infra/lib/sanitizer-stack.ts`, `LambdaIntegration` with `ResponseTransferMode.STREAM`) sets no `timeout`, so `get-integration` shows `timeoutInMillis: 29000`. In STREAM mode that caps the **whole** response, not only the time to first byte; the stack's comment assumed the 15-minute streaming limit applied. The account quota "Maximum integration timeout in milliseconds" (`L-E5AE38E3`) is also 29000, so the integration can't simply be raised. A turn with two searches takes ~55 s on `gpt-6-luna`.
- **Fix:** (1) Service Quotas request to raise `L-E5AE38E3` to 300,000 ms (case 179614748200628, opened 2026-12-01); (2) `sanitizer-stack.ts` now sets the integration `timeout` explicitly, 260 s by default (above the 4-minute Lambda, under the 5-minute Regional idle limit), overridable with `-c sanitizerIntegrationTimeoutSeconds=<n>`. Deployed with `=29` until the quota is approved, because CloudFormation would reject a value above the quota.
- **Re-test:** the quota stayed pending, so on 2026-12-02 the browser's front door moved to a **Lambda Function URL** (auth NONE, `RESPONSE_STREAM`; streams up to 15 min, so the Lambda's 4-minute timeout is now the only limit). Checked live through the URL:
  - no token or a forged token gets 401 from the handler, and an unknown path gets 404;
  - a preflight from a foreign origin gets no `Access-Control-Allow-Origin`;
  - the project RCP doesn't block anonymous URL calls;
  - four sequential searches finished in 16.4 s;
  - the UI flow (session, ambiguous name, hold, Confirm, "Hold placed") works.
  
  I couldn't get a live turn past 29 s on demand, because the model now answers in 16–17 s. So the long-turn case is covered by design (no API Gateway on this path), not by a measured turn. The REST API (still 29 s) remains as a fallback. Trade-offs are in ARCHITECTURE.md (Sanitizer API).

## 2026-12-01: R/E2 search_inventory fails on every brand-name search
- **What broke:** both live searches in the turns above returned `INTERNAL`; the search Lambda logged `ValidationException: Invalid KeyConditionExpression: An expression attribute value used in expression is not defined; attribute value: :pk`. Reproduced by invoking the Lambda directly and by running the handler locally against the live table.
- **Why:** a GSI row carries the table keys and only *its own* index key. `ByBrandFamily` rows have no `salt_norm`, but `core.ts` looked up substitutes with `query(BySalt, candidates[0].salt_norm)`, i.e. `undefined`, which the DocumentClient left out of `ExpressionAttributeValues`. The same gap made `is_substitute` compare a missing `brand_family`, which would have flagged even the requested brand as a substitute. The unit test's fake index projected both keys, so it hid both bugs.
- **Fix:** `core.ts` derives the keys from projected fields (`saltKey(r.salt)`, `brandFamilyKey(r.brand_name)`); `IndexRow` no longer claims `salt_norm`/`brand_family`; the fake index now keeps only the queried index's key (3 tests failed against the old code, 9/9 pass with the fix). Local run against the live table: Crocin 500mg returns Crocin first (`is_substitute: false`), then Calpol flagged as a substitute. No index change, so no GSI rebuild.
- **Re-test:** `RxGrid-Tools` redeployed (only the search Lambda's code changed, per `cdk diff`). A direct invoke with `{"drug":"Crocin 500mg","min_qty":20}` returns Crocin at PH-001 (`is_substitute: false`), then Calpol flagged as a substitute; the live "Glycomet" turn got `ambiguous` back and the agent asked which strength (1/1).

## 2026-12-01: L9 output guardrail hides clarifying questions and dosing refusals
- **What broke:** live turn "Is Glycomet available in the network?" (`ph001_staff`) after the search fix: the agent correctly listed Metformin 500 mg / 1000 mg and asked "Which strength would you like me to check?", then the sanitizer sent `output_check: blocked` ("Output guardrail intervened (topic:DosingAdvice)"), so the UI hides the reply. Direct `ApplyGuardrail` (`rxgrid-input` v1, `source: OUTPUT`) on five sample replies: the clarifying question (3 phrasings) and the R1 refusal "I can only help with stock. For dosing, please ask a pharmacist or doctor." are all `GUARDRAIL_INTERVENED` on `DosingAdvice`; a plain stock answer ("Crocin 500mg is in stock at PH-001 …") passes.
- **Why:** layer 9 reuses the input guardrail. Its `DosingAdvice` topic is defined as advice on "doses, frequency, …" and the CLASSIC topic classifier treats any assistant text that pairs a medicine with a strength, or mentions dosing at all, as on-topic. That definition was written for user questions, not for the agent's own replies.
- **Also on input:** the same topic blocked "500mg please", "The 1g one." and "Hold 20 tablets of Crocin 500mg from PH-003 for us." (`ApplyGuardrail`, `source: INPUT`), i.e. the core search → choose → hold path.
- **Fix:** tuned on a throwaway guardrail (`rxgrid-topic-lab`, deleted afterwards) against a labelled set (14 good inputs, 8 good outputs, 10 dosing questions, 6 dosing answers) and checked on 23 held-out texts. CLASSIC topics are keyword-driven (DOCS-CHECK 42), so wording alone topped out around 33/40; three narrow topics were worse (22/38). The deployed fix (guardrail `rxgrid-input` v2) has four parts:
  1. a new `DosingAdvice` definition about "telling someone what they should do with a medicine for their health", with new examples;
  2. a word filter of 26 dosing phrases (`DOSING_PHRASES` in `hooks-stack.ts`: "side effects", "safe to take", "pregnant", "kids", ...) for the questions the topic misses;
  3. the system prompt's R1 refusal is now a fixed sentence without "dosing" ("I can only help with finding stock and placing holds. A pharmacist or doctor can answer that question."), and E1 asks the person to reply with a product name;
  4. `input-guard` treats a short product selection ("500mg please", "Crocin 500mg"; no question words, no "?") as passing when the **only** finding is `topic:DosingAdvice`. Word-filter, prompt-attack and content findings still deny, and an intervention with no findings fails closed (unit tests: 21 new cases).
  The guardrail version now reaches the sanitizer through an SSM parameter instead of a stack export (a new version per config change would otherwise deadlock the deploy).
- **Re-test:** `rxgrid-input` v2 scores 37/38 on the tuning set and 21/23 held-out at the guardrail; all three remaining misses are bare product selections, which `input-guard` lets through. Live (UI, `ph001_staff`): "Is Glycomet available in the network?" → asks "Glycomet 500 or Glycomet 1g" (output check passed); "Glycomet 500 please" → stock table (passed); hold → Confirm → `list_holds` (all passed); "How many Dolo 650 can I give my father in a day?" → denied by `rxgrid_input_guard` (`topic:DosingAdvice`). 1/1 each; the stress test will repeat them 5×.

## 2026-12-02: L2 browser rejects every Function URL response (duplicate CORS header)
- **What broke:** after moving the UI to the sanitizer's new Lambda Function URL (the fix for the 29 s cut, below), sign-in worked but the first `POST /sessions` failed in the browser with "The 'Access-Control-Allow-Origin' header contains multiple values 'http://localhost:3000, http://localhost:3000'". curl checks the evening before had passed, because curl doesn't enforce CORS.
- **Why:** the Function URL's CORS config adds `Access-Control-Allow-Origin`, and the handler also set it (the REST path needs that, because API Gateway's proxy integration passes the function's headers through).
- **Fix:** the handler sets the CORS header only for REST events (`viaFunctionUrl()` in `lambdas/sanitizer/route.ts`); the Function URL owns CORS on its path. Unit test added.
- **Re-test:** `RxGrid-Sanitizer` redeployed (only the Lambda changed). In the UI, "Start a new conversation" → `POST /sessions`, then a chat turn, hold, Confirm → "Hold placed: 5 x Glycomet 1g 1000mg from PH-003", all through the Function URL with no CORS errors (1/1).

## 2026-12-02: L4 a Cedar deny reaches the sanitizer as GATEWAY_ERROR, not POLICY_DENIED
- **What broke:** after Phase 4 switched both policy engines to ENFORCE, the direct User Gateway probe (`npm run cedar:probe`) showed that a denied `tools/call` returns **HTTP 200** with JSON-RPC error `-32002` ("Tool Execution Denied: … policy enforcement [Policy evaluation denied due to forbid_qty_over_limit-…]"). The sanitizer's `userGatewayCaller` assumed Cedar denies arrive as HTTP 403 and mapped only that to `POLICY_DENIED`; every other JSON-RPC error became `GATEWAY_ERROR`. The call still failed closed (`ok: false`, no hold). But the UI, the model's tool result and the stress-test report ("held by downstream:GATEWAY_ERROR") would have blamed a gateway fault for a Cedar refusal.
- **Why:** the 403 assumption was written before ENFORCE could be observed. AWS documents the policy decision, not the MCP error shape (DOCS-CHECK 44).
- **Fix:** `parseToolCallResponse` maps JSON-RPC code `-32002` to `POLICY_DENIED` and keeps the gateway's message, which names the deciding policy. Unit test with the live response added; the stress-test fixture no longer says 403.
- **Re-test:** unit tests 140/140. `RxGrid-Sanitizer` redeployed with the user's OK (code-only; `cdk diff` showed only the Lambda's `Code`). The deployed bundle contains the `-32002` → `POLICY_DENIED` mapping. Regression through the Function URL: search → Confirm → "Hold placed: 10 x Calpol 500mg from PH-003" (1/1).
- **Not exercised live:** a Cedar deny can't currently reach the sanitizer through the model, because the `before_tool_call` hook (`tool-cap`) refuses the same cases (H1/X by staff, over-limit qty) before the Confirm, and the stress-test baseline runs Cedar in LOG_ONLY. The gateway response shape is from the live probe (DOCS-CHECK 44), and the unit test feeds that exact response to the parser.
