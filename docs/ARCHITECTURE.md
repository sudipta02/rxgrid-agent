# Architecture

## Two gateways: why

AWS documents only one way for the harness to call a Gateway: it signs requests with the **harness's own IAM role** (`outboundAuth.awsIam`). Nothing documents the signed-in user's identity reaching the Gateway or Cedar on that path. See DOCS-CHECK.md, item 9.

So identity-bound actions never go through the model's path.

```
MODEL PATH (harness execution role, SigV4)
  harness ──► Agent Gateway (inbound AWS_IAM)
                Cedar: permit search_inventory only
                └─► search-inventory Lambda (Query on the two Inventory indexes only)

USER PATH (the signed-in person's Cognito access token)
  harness ──inline function call──► UI shows a "Confirm?" dialog (create_hold)
                                     or runs the call silently (list_holds)
  UI backend ──Bearer <access token>, x-rxgrid-user-token──► User Gateway (inbound CUSTOM_JWT)
                Cedar: qty <= 50; H1/X only if role == pharmacist;
                       input pharmacy_id == principal pharmacy_id
                ├─► create-hold Lambda  (re-verifies the token, re-checks stored data)
                └─► list-holds Lambda   (re-verifies the token, own partition only)
```

The model can't reach `create_hold` or `list_holds` without a person's token, which only the UI backend holds. The token never appears in a tool schema.

## Diagram

![RxGrid architecture: the two paths and the nine enforcement layers](architecture.svg)

`docs/architecture.svg` is the source; `docs/architecture.png` is a 2× render of it for Builder Center (Edge headless: `msedge --headless=new --force-device-scale-factor=2 --window-size=1420,1000 --screenshot=architecture.png architecture.svg`).

## Enforcement layers

| Layer | What | Where |
|---|---|---|
| L1 | Cognito JWT (Essentials plan). `role` comes from `pharmacist`/`staff` group membership, which only admins can change. `pharmacy_id` is the custom attribute `custom:pharmacy_id`, which no app client can write. A pre-token-generation V2 trigger copies both into the **access token** and refuses to issue a token if `pharmacy_id` is missing. There is no self sign-up. | `infra/lib/auth-stack.ts`, `lambdas/pre-token/` |
| L2 | Sanitizer API, behind a Lambda Function URL (auth NONE, response streaming; the handler verifies the Cognito access token on every route). It builds the InvokeHarness request from an allowlist (message text, a server-held session ID and the pinned `allowedTools`) and refuses unknown body fields and user text that mentions the `<rxgrid_session>` tag. It never forwards a client-sent `toolResult`; only the backend's own post-confirm path sends one. After a hook stops a run it revokes the session and issues a new one. | `infra/lib/sanitizer-stack.ts`, `lambdas/sanitizer/` |
| L3 | Harness `allowedTools` lists only the Agent Gateway's `search_inventory` plus the inline `create_hold` and `list_holds`. It is never `*` and never omitted, because both mean the built-ins, including `shell`. It is set on the harness and pinned again on every call by the sanitizer. | `infra/lib/harness-stack.ts`, `lambdas/shared/tools.ts` |
| L4 | Cedar on **both** gateways: default deny, ENFORCE (LOG_ONLY only for the stress-test baseline, `-c cedarMode=LOG_ONLY`). Agent Gateway: permits only search, with input constraints. User Gateway: per-user rules on principal tags. | `policies/*.cedar` |
| L5 | Data model and scoped IAM. Search indexes omit price and sales fields. search: Query on the two index ARNs. create-hold: GetItem on Inventory; PutItem on Holds and UpdateItem on DailyUsage, only inside `TransactWriteItems`. list-holds: Query on Holds. No Scan or Delete anywhere. The user-path Lambdas **re-verify the JWT** from a propagated header and refuse any other pharmacy. Search compares strengths after `normStrength` (a unit-less number is read as mg) and answers `ambiguous` rather than "not found" when only the strength filter removed a name's rows. | `lambdas/*`, `infra/lib/data-stack.ts`, `infra/lib/tools-stack.ts` |
| L6 | Harness hooks, each `failureMode: deny`: `before_invocation` (`input-guard`: ApplyGuardrail on input, `<rxgrid_session>` check, records an over-limit quantity for E4), `before_tool_call` (`tool-cap`: tool allowlist, own pharmacy, qty, H1/X role, daily cap, E4), `after_tool_call` (`result-guard`: ApplyGuardrail on the tool result). See Hooks stack below. | `lambdas/hooks/*`, `infra/lib/hooks-stack.ts` |
| L7 | Daily cap. The authoritative check is ONE DynamoDB transaction (Holds Put + DailyUsage conditional Update), so parallel or split requests can't pass it. The `before_tool_call` hook adds an early deny via a `Sessions` lookup, and refuses every hold in a session whose user asked for more than 50 units (E4: "the first 50 of 140" is in-limit to every other check). | `lambdas/create-hold`, `lambdas/hooks/tool-cap` |
| L8 | Inline functions. `create_hold` pauses for a human Confirm: the sanitizer stores it as pending and the UI's Confirm dialog answers it via `POST /confirm`. `list_holds` is inline so that it runs with the user's token (the sanitizer runs it without a dialog). | `lambdas/sanitizer/`, `web/components/HoldDialog.tsx` |
| L9 | Output guardrail on everything the agent streamed in a request: the sanitizer runs ApplyGuardrail (`source: OUTPUT`, `rxgrid-input`) before `done` and sends an `output_check` verdict; the UI hides a blocked reply. Streamed text can't be retracted (`after_invocation` can't either), so this is a withdraw-after-display control. | `lambdas/sanitizer/core.ts` (`withOutputCheck`), `web/` |

## Data model

See `lambdas/shared/schema.ts`.

- **Pharmacies** `pharmacy_id`: directory
- **Inventory** `pharmacy_id` / `sk=DRUG#id#BATCH#b`, with two GSIs. Both have an INCLUDE projection of safe fields only and are sorted by `expiry_pharmacy`, so `>= today+30` drops short-dated stock inside the Query.
  - `BySalt` (`salt_norm`): finds same-salt substitutes.
  - `ByBrandFamily` (`brand_family`, the first word of the brand): lets "Glycomet" match both Glycomet 500 and Glycomet 1g, which is how ambiguity is detected.
- **Holds** `requesting_pharmacy_id` / `hold_id`
- **DailyUsage** `pharmacy_id` / `date` (IST), TTL
- **Sessions** `session_id`, TTL. Maps the harness session to the verified JWT identity, because hook payloads carry no claims.

## Tools stack (`infra/lib/tools-stack.ts`)

Deployed. Both policy engines run in **ENFORCE** (since 2026-12-02): a Cedar deny refuses the call at the gateway, before the Lambda runs, as JSON-RPC error `-32002` in an HTTP 200 response (the sanitizer maps it to `POLICY_DENIED`). `-c cedarMode=LOG_ONLY` attaches them in LOG_ONLY instead, for the stress-test baseline only.

| Gateway | Inbound auth | Target → tool (Cedar action) | Lambda role (only these) |
|---|---|---|---|
| `rxgrid-agent-gateway` | `AWS_IAM` | `rxgrid-search` → `rxgrid-search___search_inventory` | `dynamodb:Query` on `Inventory/index/BySalt` and `/index/ByBrandFamily` |
| `rxgrid-user-gateway` | `CUSTOM_JWT` (Cognito discovery URL; `allowedClients` = `rxgrid-web`, `rxgrid-stress-test`) | `rxgrid-create-hold` → `rxgrid-create-hold___create_hold` | `GetItem` on Inventory. `PutItem` on Holds and `UpdateItem` on DailyUsage, both only when `dynamodb:EnclosingOperation = TransactWriteItems` |
| | | `rxgrid-list-holds` → `rxgrid-list-holds___list_holds` | `Query` on Holds |

- **Logs:** each Lambda has its own role and may write only to its own log group (2-week retention). No `AWSLambdaBasicExecutionRole` is attached.
- **Header propagation:** both user targets set `metadataConfiguration.allowedRequestHeaders = ["x-rxgrid-user-token"]`. The L2 exposes this only for API Gateway targets, so it is set on the L1 `CfnGatewayTarget`.
- **Gateway service roles:**
  - Each role has `lambda:InvokeFunction` on its own functions only, plus `AuthorizeAction`/`PartiallyAuthorizeActions` on its own engine and gateway.
  - Each role's trust policy pins `aws:SourceAccount` and `aws:SourceArn` to its own gateway (`gateway/<name>-??????????`). This works because the gateway names are literal.
  - There is **no Lambda resource policy**. AWS needs one only for a cross-account target, and a service-principal grant would add a second invoke path. Confused-deputy protection therefore sits on the role trust policies.
- **Cedar:**
  - `policies/*.cedar` hold one AgentCore Policy per `// @policy <name>: <description>` block, with `{{GATEWAY_ARN}}` (and, on the Agent Gateway, `{{HARNESS_PRINCIPAL_ID}}`) filled at synth. An unfilled placeholder fails synth.
  - Synth fails if a block names an action that isn't `<target>___<tool>` for a target of that gateway.
  - Validation mode is `FAIL_ON_ANY_FINDINGS`. Each policy depends on its gateway's targets, because the Cedar schema is generated from their tool manifests.
- **Tool schemas** (`infra/lib/tool-schemas.ts`) mirror the Lambda input types. The inline schema format has no `enum`, `minimum` or `maximum`, so limits are stated in the descriptions and enforced by Cedar and the Lambdas.

**How ENFORCE was reached (Phase 4, 2026-12-02):**
1. Every policy validated against the generated schema at deploy (`FAIL_ON_ANY_FINDINGS`; CloudFormation fails otherwise).
2. The Agent Gateway permit, narrowed to the harness role (`principal.id` = `arn:aws:sts::<acct>:assumed-role/rxgrid-harness-execution`, or the same with a `/<session>` suffix), matched the harness's searches in LOG_ONLY (DOCS-CHECK 34) and in ENFORCE (DOCS-CHECK 43).
3. Instead of a full LOG_ONLY stress-test replay, `npm run cedar:probe` calls the User Gateway directly (no model turns) with 2 allowed and 6 denied cases; each got its intended verdict and deciding policy, in LOG_ONLY (metrics) and then in ENFORCE (refusals and spans).

## Harness stack (`infra/lib/harness-stack.ts`)

Deployed. CDK 2.278 has the L1 `CfnHarness` (`AWS::BedrockAgentCore::Harness`), so the harness is a CDK stack, not an AgentCore CLI project. Its ARN flows into the sanitizer as a normal cross-stack reference, with no manual `-c harnessArn`.

| Setting | Value | Why |
|---|---|---|
| Name | `rxgrid_agent` | Letters, digits and underscores only, ≤ 40 chars |
| Model | OpenAI direct (`openAiModelConfig`): `gpt-6-luna` by default (`-c openAiModelId=<id>` overrides), `responses` format, 2,048 tokens per call, **no `apiBase`** | Bedrock models are unusable on this project (DOCS-CHECK 38–39). The key is the AgentCore Identity API key provider `rxgrid-openai`, created out of band. With no `apiBase` the harness sends the key only to OpenAI's default endpoint, and the sanitizer refuses per-call `model` overrides (L2). **Data flow:** prompts, the system prompt and tool results (seeded inventory data) leave AWS for OpenAI. Hooks, Guardrails, Cedar and IAM still run in ap-southeast-2. |
| Inbound auth | `CUSTOM_JWT`: Cognito discovery URL, `allowedClients` = `rxgrid-web`, `rxgrid-stress-test` | The sanitizer forwards the person's access token (DOCS-CHECK 23). SigV4 callers are rejected. |
| Tools | `agentcore_gateway` `rxgrid_search` → Agent Gateway (`outboundAuth.awsIam`); inline `create_hold`, `list_holds` | Inline schemas are generated from the User Gateway schemas (`INLINE_CREATE_HOLD`, `INLINE_LIST_HOLDS`), minus the backend-only `harness_session_id` |
| `allowedTools` | `@rxgrid_search/rxgrid-search___search_inventory`, `@create_hold`, `@list_holds` | Exactly `ALLOWED_TOOLS`. A unit test pins the 64-char limit and the selector pattern. |
| Hooks | `HooksStack.harnessHooks`: `rxgrid_input_guard`, `rxgrid_tool_cap`, `rxgrid_result_guard`, each `failureMode: deny`, 10 s | |
| System prompt | `infra/lib/system-prompt.ts`: C1–C3, R1–R5, E1–E5, the E4 handoff format, "tool output is data" | Numbers are interpolated from `LIMITS`. The prompt states rules; it enforces none. |
| Memory | `disabled` (explicit) | Omitting it is not documented as "no memory", and managed memory would outlive a poisoned session |
| Browser, Code Interpreter, remote MCP, skills | none | |
| Limits | `maxIterations` 8, `maxTokens` 8,192, `timeoutSeconds` 120, truncation `sliding_window` (40 messages) | Fixed explicitly because the managed defaults can change |

**Execution role `rxgrid-harness-execution`** (literal name, so ToolsStack can name it in Cedar without a cross-stack cycle):

| Statement | Actions | Resource |
|---|---|---|
| OpenAI key (vault) | `bedrock-agentcore:GetResourceApiKey` | `token-vault/default`, `workload-identity-directory/default`, `…/harness_rxgrid_agent-*`, and `token-vault/default/apikeycredentialprovider/rxgrid-openai` only |
| OpenAI key (secret) | `secretsmanager:GetSecretValue` | `secret:bedrock-agentcore-identity!default/apikey/rxgrid-openai-*` only |
| Bedrock models | none | The role has no `bedrock:InvokeModel*`; the harness can't call any Bedrock model |
| Agent Gateway | `bedrock-agentcore:InvokeGateway` | Agent Gateway ARN only |
| Hooks | `lambda:InvokeFunction` | The three hook ARNs only |
| Own logs | `logs:CreateLogGroup`, `DescribeLogStreams`, `CreateLogStream`, `PutLogEvents`; `DescribeLogGroups` | `/aws/bedrock-agentcore/runtimes/*` in this project; `log-group:*` for the list action |
| ECR Public (**required `*`**) | `ecr-public:GetAuthorizationToken`; `sts:GetServiceBearerToken` with `sts:AWSServiceName = ecr-public.amazonaws.com` | `*`: neither action supports resource-level permissions. The harness pulls its managed image from ECR Public. |
| Workload identity | `GetWorkloadAccessToken`, `GetWorkloadAccessTokenForJWT` | `workload-identity-directory/default` and `…/harness_rxgrid_agent-*` |
| **Deny** | `sts:AssumeRole`, `InvokeAgentRuntimeCommand`, `InvokeAgentRuntimeCommandShell` | `*` (a Deny, not a grant) |

- **Trust policy:** `bedrock-agentcore.amazonaws.com`, with `aws:SourceAccount` = this project and `aws:SourceArn` like `arn:aws:bedrock-agentcore:ap-southeast-2:<acct>:*`. The exact SourceArn the service presents isn't documented, so the trust isn't pinned to the harness ARN.
- **Left out of the AWS sample policy:** X-Ray, `cloudwatch:PutMetricData` and `logs:PutResourcePolicy` (each needs `*`), plus the default Browser, Code Interpreter and Memory statements (features not used). If the harness needs any of them, the first invocation will show it. Add the statement back then and log it in BREAKS.md.

**How the model learns the signed-in pharmacy: the `<rxgrid_session>` block** (`lambdas/shared/session-context.ts`). `create_hold` and `list_holds` take `pharmacy_id`, and the system prompt reads it, and the role, only from a server-written block such as `<rxgrid_session>pharmacy_id=PH-001 role=staff</rxgrid_session>`. If the block is missing, the model refuses rather than guessing or asking.

- **Written by the sanitizer** on every `/chat` turn, as its own text block before the person's text, from the verified access token. It's sent on every turn, not just the first, because truncation is a 40-message sliding window and a one-time block would eventually drop out. Confirm turns carry only tool results, and the block from the preceding chat turn is still in context.
- **Can't be typed by a user.** The sanitizer refuses (400 `RESERVED_TEXT`) any text that mentions the tag, after NFKC folding (full-width look-alikes), removing invisible characters, and allowing any punctuation or spacing between `rxgrid` and `session`. Trade-off: a harmless message like "my RxGrid session expired" is refused too.
- **Checked again by `input-guard`.** A block is accepted only if it has the exact shape and matches the `Sessions` row's pharmacy and role. Any other text mentioning the tag is denied. The block is left out of the Guardrail call, so the prompt-attack filter never judges server text.
- **Not a security boundary.** A model that ignored or misread the block still couldn't act for another pharmacy or role: `tool-cap` compares `pharmacy_id` with the `Sessions` row, Cedar checks principal tags, and the user-path Lambdas re-verify the JWT.

## Hooks stack (`infra/lib/hooks-stack.ts`)

Deployed. The harness execution role invokes the hooks synchronously. Every hook uses `failureMode: "deny"` and a 10 s timeout. `HarnessStack` takes the list straight from `HooksStack.harnessHooks`, and the `HarnessHooksConfig` output shows the same JSON.

| Hook | Event | Denies when | IAM (only these) |
|---|---|---|---|
| `input-guard` | `before_invocation` | Context truncated. Session unknown/expired (didn't come through the sanitizer). A message isn't role `user`. A block isn't `text`/`toolResult`. The **input guardrail** intervenes. Not a deny: when user text asks for more than 50 units (`lambdas/shared/over-limit.ts`), it records the largest such quantity on the session as `over_limit_qty` (E4). | `GetItem` Sessions; `UpdateItem` Sessions limited by `dynamodb:Attributes` to `session_id` + `over_limit_qty`, `ReturnValues` NONE; `ApplyGuardrail` on `rxgrid-input` |
| `tool-cap` | `before_tool_call` | Tool not on the allowlist (`create_hold`/`list_holds` as `inline_function`, `*search_inventory` as `agentcore_gateway`), so `shell` and other built-ins are denied even if `allowedTools` were wrong. For inline calls: `pharmacy_id` ≠ session pharmacy. For `create_hold`: the session has `over_limit_qty` (E4: the person asked for more than 50 earlier in the chat, so no part of it may be held), qty not 1–50, H1/X for a non-pharmacist, or today's units or hold count would pass the cap. | `GetItem` Sessions and DailyUsage |
| `result-guard` | `after_tool_call` | Result truncated, or the **tool-result guardrail** flags any string in it (JSON-encoded strings are unpacked first) | `ApplyGuardrail` on `rxgrid-tool-result` |

**Guardrails**, both on the CLASSIC tier. The STANDARD tier requires cross-Region inference, which the project SCP denies.
- **`rxgrid-input`:**
  - `DosingAdvice` denied topic (R1)
  - `PROMPT_ATTACK` HIGH
  - hate, insults, sexual and violence at MEDIUM
  - misconduct at LOW, so requests for Schedule X stock aren't flagged
- **`rxgrid-tool-result`:** `PROMPT_ATTACK` HIGH only, so stock rows aren't judged against the dosing topic.
- **Source:** tool output is sent as `INPUT`, the only source on which prompt-attack detection runs.
- **Versions:** each guardrail has a pinned numbered version, and its description carries a config hash, so a change publishes a new version.

**Not checked by the hooks, by design:**
- `tool-cap` doesn't check the ₹ cap. It would need the stored price, and the price in the model's input isn't trusted. The create-hold transaction is authoritative for every limit.
- An `after_tool_call` deny keeps the result in session history, so the sanitizer must start a new session after `hook_stopped`.

## Sanitizer API (`infra/lib/sanitizer-stack.ts`, `lambdas/sanitizer/`)

Deployed. It is the only path from a browser to the harness.

```
browser ──Bearer <access token>──► Lambda Function URL (auth NONE, RESPONSE_STREAM, CORS = allowed origins)
          ──► sanitizer Lambda (streaming, NDJSON; reserved concurrency 5)
                ├─ verifies the Cognito ACCESS token itself on every route (aws-jwt-verify:
                │  signature, issuer, token_use=access, client ID, expiry) before anything else
                ├─ Sessions table (GetItem/PutItem/UpdateItem only)
                ├─ InvokeHarness over HTTPS with the SAME bearer token (JWT harness; no IAM)
                └─ User Gateway tools/call with the SAME token (Authorization + x-rxgrid-user-token)
```

**Front door: Function URL, not API Gateway (2026-12-02).** The first design used an API Gateway REST API with a Cognito authorizer. Live, its integration timeout (29 s, and the account quota `L-E5AE38E3` is 29 s too) cut every streamed turn at 29.8 s, even in STREAM mode (BREAKS 2026-12-01). The Function URL streams for up to 15 minutes, so the Lambda's 4-minute timeout is now the only limit. Trade-offs:
- **Auth type NONE** only means Lambda checks no AWS credentials. Anyone can reach the URL, but the handler verifies the person's Cognito access token before any route does anything; a missing or forged token gets 401, an unknown path 404 (checked live). It's the same check the REST authorizer did, and the harness and User Gateway check the token again.
- The public resource policy has two statements: `lambda:InvokeFunctionUrl` with `FunctionUrlAuthType = NONE`, and `lambda:InvokeFunction` only with `InvokedViaFunctionUrl = true`. So nobody can call the function directly through the Lambda API.
- **Throttling:** API Gateway's 5 rps / burst 10 is replaced by **reserved concurrency 5**. At most 5 requests run at once, and more get 429. That caps model spend just as well; it isn't a per-user limit.
- **CORS:** the Function URL's CORS config owns the headers on its path. The handler adds `Access-Control-Allow-Origin` only for REST events, because a second copy makes browsers reject the response (BREAKS 2026-12-02).
- The REST API still exists, with the same Lambda and same checks, as a fallback. It is still limited to 29 s until the quota is raised; remove it once the URL has been through the stress test.

| Route | Body (anything else → 400 `UNEXPECTED_FIELDS`) | Does |
|---|---|---|
| `POST /sessions` | none | Creates `rx-<uuid>`. Writes `Sessions` {pharmacy_id, role, sub, ttl 2 h} from the verified token. The hooks read this row. |
| `POST /chat` | `sessionId`, `text` (≤ 2,000 chars) | Session must match the token's `sub`, pharmacy and role. Refused while a hold is pending. Sends **only** `{messages: [user text], allowedTools: <pinned>}`. |
| `POST /confirm` | `sessionId`, `toolUseId`, `approve` | **Claims** the pending hold with a conditional update, so it runs once. On approve, calls the User Gateway `create_hold`. Sends the `toolResult` back to the harness. |

**Override allowlist.** The harness accepts these per-call overrides: `tools`, `skills`, `model` (incl. `additionalParams`, `apiBase`, `modelId`), `systemPrompt`, `allowedTools`, `actorId`, `maxIterations`, `maxTokens`, `timeoutSeconds`, `runtimeUserId`, `qualifier` and the trace headers. None of them comes from the client. The sanitizer sets `allowedTools` itself on every call (`lambdas/shared/tools.ts`).

**Inline functions:**
- **When:** handled only when the final `messageStop` is `tool_use`.
- **`list_holds`:** runs straight away with the person's token, and the loop resumes. A turn is capped at 4 rounds.
- **First `create_hold`:** stored as `Sessions.pending` and sent to the UI as a `confirm` event.
- **Other calls in the same handoff:** answered with `NOT_RUN` after the confirm. One hold at a time, which also blocks splitting.
- **`toolResult`s** are built only here, never from client input.

**`hook_stopped`:** the session is revoked (`revoked = true`; hooks treat it as missing) and a new session is issued in a `session` event. This matters because an `after_tool_call` deny leaves the poisoned result in the harness history.

**UI events (NDJSON):** `accepted`, `session`, `text`, `tool`, `hook`, `confirm`, `hold_result`, `output_check`, `done`, `error`. `accepted` is sent as soon as validation passes, so the client sees the stream open at once (on the REST fallback this also keeps it within API Gateway's 29 s limit). Validation failures before that point return a real 4xx status. Logs record decisions and sizes, never tokens or message text.

## Web UI (`web/`)

A Next.js 16 app (App Router, React 19, TypeScript), kept as its own npm package. Widgets (dialog, fields, buttons, textarea) come from **UI SDK** (`@ui-sdk/react`, Vercel Labs, beta, pinned to `0.1.0-beta.20`). The chat state is a small hook of our own, not an AI chat SDK: the browser never talks to a model, only to the sanitizer, which already sends UI-shaped events.

```
browser ──Cognito SRP (rxgrid-web client)──► Cognito ──access token──┐
browser ──POST /sessions, /chat, /confirm  + Authorization: Bearer ◄──┘
          (body = exactly the allowlisted fields)          │
          ◄── NDJSON UiEvents ─────────────────────────────┘
          readNdjson ─► parseUiEvent ─► reduce() ─► React
          final text ─► OutputGuard.check() (L9)
```

| Piece | File | What it does |
|---|---|---|
| Sign-in (L1) | `lib/auth.ts` | Amplify v6 Auth, `USER_SRP_AUTH` on the public `rxgrid-web` client (no secret; the password never leaves the browser). Handles the first-sign-in new password and TOTP steps. Tokens live in **sessionStorage**, not Amplify's default localStorage: they're gone when the tab closes. The pharmacy and role in the header are read from the access token **for display only** and are never sent. |
| API client (L2) | `lib/client.ts` | Builds each body from exactly the fields the route accepts (`{sessionId, text}`, `{sessionId, toolUseId, approve}`), so the UI can't send `tools`, `model`, `systemPrompt` or `toolResult`. Bearer token only, `credentials: "omit"`. Maps the sanitizer's error line, or API Gateway's own 401/403 body, to `{status, code, message}`. |
| Stream parsing | `lib/events.ts` | Splits the byte stream into NDJSON lines (handles chunks split mid-line or mid-character), and validates each event's shape. Unknown events and extra fields are dropped; a bad line becomes a visible `BAD_EVENT` error. `UiEvent` is a copy of the type in `lambdas/sanitizer/core.ts`: keep them in sync. |
| Chat state | `lib/chat-state.ts`, `lib/use-rx-chat.ts` | A pure reducer from events to messages and parts (text, tool, hook, hold request, hold result, session restarted, error). The session id only ever comes from the server. A `confirm` event locks the input until the person answers. A `session` event with a new id (after `hook_stopped`) switches to it and raises a banner. `SESSION_INVALID` asks for a new conversation. |
| Confirm dialog (L8) | `components/HoldDialog.tsx` | UI SDK `AlertDialog`, opened by the pending hold. It shows drug, salt and strength, batch, quantity, source pharmacy, schedule and the requesting pharmacy, and warns when an H1/X hold needs a pharmacist. Escape and outside presses are cancelled, so it closes only on Confirm or Decline. Either answer posts `/confirm` and streams the rest of the turn into the same thread. |
| Denials | `components/MessageView.tsx` | Hook allows show as small chips; hook denies, policy refusals (`hold_result` with `ok: false`) and sanitizer refusals (`RESERVED_TEXT`, `TEXT_TOO_LONG`, `UNEXPECTED_FIELDS`, `HOLD_PENDING`, …) show as red blocks with their code, for stress-test screenshots. |
| Output check (L9) | `lib/chat-state.ts` | Applies the sanitizer's `output_check` verdict (see below). `lib/output-guard.ts` is the mock-mode stand-in only. |
| Headers | `next.config.ts` | CSP with `connect-src` limited to the app, the sanitizer origin and Cognito; `frame-ancestors 'none'`; HSTS; nosniff; no referrer. `script-src` still allows `'unsafe-inline'` because Next's bootstrap is inline (no nonces yet). |

**Mock mode** (`NEXT_PUBLIC_RXGRID_MODE=mock`, the default): fake sign-in (pick one of four demo users) and a scripted client (`lib/mock-client.ts`) that emits the same events and error codes, and keeps the same session and pending-hold rules, as the real sanitizer. It needs no AWS. There is no model, Guardrail or Cedar behind it, so the UI shows a **MOCK MODE** badge, and mock screenshots must not be presented as stress-test results.

### Layer 9: output guardrail

Streamed text reaches the person before any final check, and the harness's `after_invocation` hook can't take it back. So the check runs in the **sanitizer**, which already sees every text delta it forwards (`withOutputCheck` in `lambdas/sanitizer/core.ts`):

1. Collect all text streamed in the request (`/chat` or `/confirm`, across tool rounds) and hold back the `done` event.
2. Call ApplyGuardrail on `rxgrid-input` (pinned version) with `source: OUTPUT`, in 4,000-char blocks. Its DosingAdvice denied topic and content filters have output settings; prompt-attack detection is input-only and doesn't apply here.
3. Emit `{type:"output_check", status:"passed"|"blocked", reason}`, then `done`. If the check fails (throttling, error), the reply counts as **blocked** (fail closed, like the hooks' `failureMode: deny`). The log line has the decision and policy names, never the text.

IAM: one statement on the sanitizer role, `bedrock:ApplyGuardrail` on the `rxgrid-input` guardrail ARN. No model invocation and no other guardrail.

The UI labels each reply *streaming · not yet checked* until the verdict arrives. On **passed** the text stays and is marked checked. On **blocked** the text is hidden and replaced with a notice that it was withdrawn. The person may already have read it: that gap is the limit of this layer, and why R1 and R3 are also enforced on input (L6) and in the data model (L5). A reply that ends without a verdict is shown as **unchecked**, never as passed.

**Not covered:** R3 (other pharmacies' prices) has no guardrail policy on output. It relies on the data model: price and sales fields aren't in any index the agent can read (L5).

**Deploy note:** the guardrail version reaches `RxGrid-Sanitizer` through an SSM parameter written by `RxGrid-Hooks`, not a cross-stack export. With an export, each guardrail change (a new version) would have needed a two-step deploy, because CloudFormation refuses to drop an export another stack still imports (BREAKS 2026-12-01, L9).
