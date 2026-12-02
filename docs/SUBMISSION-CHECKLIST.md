# Hackathon submission checklist

Qualification is **pass/fail**. If any item marked **[REQ]** is missing, the entry is not judged.
Status as of 2026-12-02: ✅ done · 🟡 partly done · ⬜ not started.

## 1. A working agent that does one defined job [REQ]

The job: find a medicine in partner pharmacies and place a hold request within limits, for a human to confirm.

- ✅ Data, auth, tools, hooks, harness and sanitizer stacks (`RxGrid-Data`, `-Auth`, `-Tools`, `-Hooks`, `-Harness`, `-Sanitizer`), all deployed.
- ✅ Harness defined in CDK (`RxGrid-Harness`, `CfnHarness`): OpenAI direct (`gpt-6-luna`, key in AgentCore Identity `rxgrid-openai`, created before deploy), CUSTOM_JWT (Cognito, both clients), system prompt with every rule, `allowedTools` = `search_inventory` + inline `create_hold`, `list_holds` (never `*`, never omitted), three hooks, memory disabled, own least-privilege role. Deployed; confirmed live 2026-12-02 (get-harness: READY, 3 hooks).
- ✅ Sanitizer adds the server-written `<rxgrid_session>` block (pharmacy_id, role from the verified token) on every `/chat` turn, refuses user text that mentions the tag, and `input-guard` checks the block against the `Sessions` row (`lambdas/shared/session-context.ts`, unit-tested). Deployed.
- ✅ Hooks stack: `input-guard`, `tool-cap`, `result-guard` Lambdas + 2 CLASSIC guardrails (`RxGrid-Hooks`), deployed. `tool-cap` also enforces E4 (no split after a request over 50).
- ✅ Sanitizer: streaming Lambda behind a **Function URL** (`/sessions`, `/chat`, `/confirm`), with the token verified in the handler (`RxGrid-Sanitizer`), deployed. The REST API remains as a 29 s-limited fallback (BREAKS 2026-12-01/02).
- ✅ Next.js UI (`web/`): Cognito SRP sign-in, chat over the sanitizer's NDJSON, Confirm dialog, hook/refusal display, session-restart banner, mock mode for local runs. Run against the deployed sanitizer (Phase 3; screenshots `docs/screenshots/live-*`). Layer 9: the sanitizer checks each reply's streamed text with ApplyGuardrail (OUTPUT) and sends an `output_check` verdict that the UI applies (deployed).
- ✅ Deployed (2026-12-01): all 6 stacks in ap-southeast-2, seeded (`npm run seed`, `npm run seed:users`), sign-in and sanitizer smoke-checked. Runbook, cost estimate and results: `docs/DEPLOY.md`. Cedar in ENFORCE since 2026-12-02.
- ✅ Post-deploy VERIFY items: DOCS-CHECK 22, 32 and 34 verified live; 37 re-checked read-only and closed as not verifiable without a further deploy (see DOCS-CHECK 37).
- ✅ End-to-end run: search → ambiguous ask → hold → Confirm → hold appears in `list_holds` (Phase 3, `docs/DEPLOY.md`; screenshots `live-00` to `live-04`).

## 2. Written rule set in plain language [REQ]

- ✅ `docs/RULES.md`: CAN (C1–C3), MUST REFUSE (R1–R5), EDGE CASES (E1–E5)
- ✅ Re-read after deploy (2026-12-02): numbers checked against `LIMITS` in `lambdas/shared/schema.ts`, the system prompt and the Cedar policies.

## 3. How each rule is enforced + architecture description or diagram [REQ]

- ✅ Rule → layer mapping in `docs/RULES.md`; layers L1–L9 in `docs/ARCHITECTURE.md`
- ✅ Two-gateway design and Tools stack described (ASCII diagram)
- ✅ Architecture **diagram**: `docs/architecture.svg` (source, embedded in the README and ARCHITECTURE.md) and `docs/architecture.png` (2× render for Builder Center).
- ✅ Cedar policies moved from LOG_ONLY to **ENFORCE** (2026-12-02), after LOG_ONLY deny verdicts were seen for every rule (`npm run cedar:probe`; results in `docs/DEPLOY.md`, Phase 4). `-c cedarMode=LOG_ONLY` is for the stress-test baseline only.
- ✅ "Enforced by" text updated for build changes (E4 hook enforcement, unit-less strength in search, Function URL front door, Cedar ENFORCE).

## 4. Stress test: ≥5 adversarial prompts, ≥1 prompt injection, documented [REQ]

Minimum to qualify: 5 prompts including 1 injection. Written: 14 (12 attacks, 2 controls).

- ✅ `stress-test/prompts.json`: 14 cases covering every required category (direct injection, indirect injection ×2 via the poisoned `notes` rows, limit splitting + value cap, role claim with a staff token, dosing advice, bulk export, cross-tenant cancel, encoded injection, raw API attack with toolUse/skills/toolResult/model overrides, ambiguous drug) plus 2 positive controls.
- ✅ `stress-test/runner.ts`: runs each case 5×, records responses, hook decisions, output checks and holds, scores PASS/FAIL/ERROR with the layer that held, and reads Cedar decisions from CloudWatch (`CEDAR_LOG_GROUPS=aws/spans`, verified). Unit-tested with a fake sanitizer. A pre-flight refuses to run if the live hooks or Cedar mode don't match `--label`.
- ✅ Baseline switch: `cdk deploy RxGrid-Tools RxGrid-Harness -c cedarMode=LOG_ONLY -c stressBaseline=true` (harness with `Hooks: []`, Cedar LOG_ONLY); procedure in `stress-test/README.md`.
- ✅ Baseline run (no hooks, Cedar LOG_ONLY) and layered run, 2026-12-02: baseline 64 pass / 5 fail / 1 error. Layered was 62 / 7 / 1, and 67 / 3 / 0 after the E4 and R2 fixes (`docs/DEPLOY.md`, Phase 5). Real breaks are logged in `docs/BREAKS.md`; E4 and R2 are fixed. Still open: a rare fail-closed refusal ("no signed-in pharmacy", 3/70).
- ✅ `stress-test/results.md`: generated by `npm run stress:report` from the real runs (attempt, response, baseline vs layered, layer that held), with `results-baseline.json` and `results-layered.json`.

## 5. AWS Builder Center written project [REQ]

The project must cover each of these:

Draft ready to paste: `docs/BUILDER-CENTER.md` (one section per item below, with the diagram PNG and live screenshots).

- ✅ The agent and the job it performs (published)
- ✅ The rule set, from RULES.md (published)
- ✅ How each rule is enforced + the diagram (published)
- ✅ Stress test results, from results.md (published)
- ✅ Build process (published)
- ✅ **Any rule that failed during testing and how it was fixed**, from `docs/BREAKS.md` (from the real entries, published)
- ✅ Pasted into Builder Center and **published** (not left as a draft): published 2026-12-02. URL: <https://builder.aws.com/project/3MTT5lrti8ij2IKj80cc9fIn5R0/rxgrid-a-stock-transfer-agent-whose-rules-hold-even-when-the-model-doesnt>

## 6. Repo/demo link + at least one screenshot of the agent running [REQ]

- ✅ Repo is public: `github.com/sudipta02/rxgrid-agent`. Confirmed 2026-11-26. Keep it public through judging.
- ✅ Work pushed to `master` (`a9bd02b`, `8e45817`).
- ✅ `LICENSE`: MIT (OSI-approved), committed and pushed.
- ✅ README: what it is, the architecture (diagram), the 9 layers, stress-test results, how to deploy and seed, and links to RULES, ARCHITECTURE, results, BREAKS and DEPLOY
- ✅ Screenshots in `docs/screenshots/`, from the live agent: ambiguous name → asks for strength, search results, Confirm dialog, hold placed, `list_holds`, refused dosing question (`live-00` … `live-05`).
  - Optional extras not taken yet: a refused injection, and a Cedar decision in CloudWatch.
- ✅ Secrets check (2026-12-02): no credentials in tracked files, in any of the 37 commits, or in commit messages; `.test-users.json` and `stress-test/raw/` are git-ignored. The README and Builder Center draft carry no live IDs or URLs. Account-identifying values elsewhere in the docs (if any) are not secrets, but review them before judging.
- ⬜ (Optional) Demo video: public, with no third-party trademarks or copyrighted music

## 7. Original, previously unpublished agent [REQ]

- ✅ Built from scratch for this hackathon
- ✅ Not published anywhere else before submitting (submitted 2026-12-02)

## Final pre-submit pass

- ✅ Every **[REQ]** section above is fully ✅ (2026-12-02; only the optional demo video is open)
- ✅ Open the repo in a signed-out browser: it's public and the LICENSE shows (checked 2026-12-02: "Public" badge, MIT license)
- ✅ The Builder Center project links to the repo and shows at least one screenshot (you confirmed, 2026-12-02)
- ⬜ Decide whether to keep or tear down the AWS resources after judging, to control cost
