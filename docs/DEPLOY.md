# Deploy plan

How to deploy RxGrid to the project's AWS account, test it, and tear it down. Everything runs in **ap-southeast-2** with the AWS CLI profile `rxgrid`. Commands are PowerShell, run from the repo root unless a step says otherwise.

**Status (2026-12-01): deployed and seeded.**
- Done: Phase 0 (budget `rxgrid-monthly`, $10/month excluding credits, email alerts at 50%/100% actual and 100% forecast; the `rxgrid-openai` key provider), Phase 1, and Phase 2.
- Phase 3 done (results below). The 29 s cut was fixed by moving the browser's front door to a Lambda Function URL (2026-12-02).
- Not done yet: Phase 4 onwards.

Each step marked 💲 creates billable resources or spends credits: run it only after an explicit go-ahead.

## What gets created

| Stack | Resources | Charged when |
|---|---|---|
| `RxGrid-Data` | 5 DynamoDB tables, on-demand, one Region, no backups | per read/write; storage is a few KB |
| `RxGrid-Auth` | Cognito user pool (Essentials), 2 app clients, 2 groups, pre-token Lambda | per monthly active user, beyond the free 10,000 |
| `RxGrid-Tools` | 3 tool Lambdas, Agent + User AgentCore Gateways, 2 Cedar policy engines (6 policies, LOG_ONLY) | per gateway call and per authorization; tool indexing ≈ $0.0006/month |
| `RxGrid-Hooks` | 3 hook Lambdas, 2 Bedrock guardrails (CLASSIC) with pinned versions | per 1,000-character text unit checked |
| `RxGrid-Harness` | AgentCore harness (OpenAI `gpt-6-luna`) and its execution role | per second of microVM CPU and memory while a session runs |
| `RxGrid-Sanitizer` | Lambda Function URL (streaming; reserved concurrency 5; token verified in the handler), plus the original REST API kept as a fallback | Lambda request and second (Function URLs have no extra charge) |

Nothing here has an hourly charge: no NAT gateways, no provisioned capacity, no instances. Idle, the stacks cost cents per month (log storage, gateway tool index).

The CDK bootstrap stack (`CDKToolkit`), if missing, adds an S3 bucket for Lambda bundles, an empty ECR repository and deploy roles.

## Cost estimate

Script: computed, not estimated by hand. Prices are from the public pricing pages read on 2026-11-30. Where a page shows no Sydney price, the US East price is used with a **30% markup**.

| Item | Price used | Assumption per agent turn |
|---|---|---|
| Harness (AgentCore Runtime v2 microVM) | $0.1276 / vCPU-hour, $0.0169 / GB-hour, per second; idle is billed | 15 vCPU-seconds of active CPU (CPU scales to zero while waiting on OpenAI); 2 GB held for 5 minutes |
| Guardrails (content filters, denied topics) | $0.15 per 1,000 text units, per policy; 1 unit = 1,000 characters | input 1 unit × 2 policies, tool result 5 units × 1, output 2 units × 2 |
| Gateway | $0.005 per 1,000 calls | 3 calls |
| Policy (Cedar) | $0.000025 per authorization | 3 authorizations |
| Identity (API key reads) | $0.010 per 1,000 requests | 4 requests |
| API Gateway REST | $3.50 per million | 2 requests |
| Lambda, DynamoDB, CloudWatch Logs | standard on-demand rates | sanitizer 512 MB × 30 s; 7 smaller invocations; ~200 KB of logs |
| Cognito | free up to 10,000 MAU | 4 test users |

| Scenario | AWS credits |
|---|---|
| Planned: deploy + both stress-test runs (~170 turns) + ~130 manual/debug turns, one month idle | **≈ $2.30** (≈ $0.007 per turn) |
| 10× that volume (3,000 turns) | **≈ $22**, about a fifth of the $100 credits |

The harness and the guardrails are most of it. Two assumptions are the least certain: the harness microVM's size, and how long an idle session is kept, because the pricing page doesn't say.

**OpenAI is separate:** every turn calls `gpt-6-luna` on your OpenAI account, roughly 300–3,000 calls for the scenarios above, billed by OpenAI and not covered by AWS credits.

## Phase 0: before deploying (you)

1. **Sign in to AWS.** The CLI session for `rxgrid` has expired.
   ```powershell
   aws login --profile rxgrid
   ```
2. **Confirm the Region:** ap-southeast-2, in AWS Settings → View all projects → Overview → Additional Info → Region.
3. **Set a budget alert.** On the Free plan, usage is paid from credits. A budget that counts credits would show ≈ $0 and never alert, so set it to **exclude credits**. Easiest is the Billing console: Budgets → Create budget → Cost budget, $10/month, untick "Credits" in the advanced options, and add alerts at 50% and 100% actual and 100% forecasted, sent to your email. Or with the CLI (Budgets lives in us-east-1; if the project SCP denies the call, use the console):
   ```powershell
   $acct = aws sts get-caller-identity --profile rxgrid --query Account --output text
   aws budgets create-budget --profile rxgrid --region us-east-1 --account-id $acct `
     --budget '{\"BudgetName\":\"rxgrid-monthly\",\"BudgetLimit\":{\"Amount\":\"10\",\"Unit\":\"USD\"},\"TimeUnit\":\"MONTHLY\",\"BudgetType\":\"COST\",\"CostTypes\":{\"IncludeCredit\":false,\"IncludeRefund\":false}}' `
     --notifications-with-subscribers '[{\"Notification\":{\"NotificationType\":\"ACTUAL\",\"ComparisonOperator\":\"GREATER_THAN\",\"Threshold\":50,\"ThresholdType\":\"PERCENTAGE\"},\"Subscribers\":[{\"SubscriptionType\":\"EMAIL\",\"Address\":\"<your email>\"}]},{\"Notification\":{\"NotificationType\":\"FORECASTED\",\"ComparisonOperator\":\"GREATER_THAN\",\"Threshold\":100,\"ThresholdType\":\"PERCENTAGE\"},\"Subscribers\":[{\"SubscriptionType\":\"EMAIL\",\"Address\":\"<your email>\"}]}]'
   ```
   Budget alerts are checked about once a day, so they catch drift, not a runaway hour.
4. **Create the OpenAI key credential provider `rxgrid-openai`** in AgentCore Identity. The key must never go into CDK, the repo or chat. Use the AgentCore console (Identity → add an API key credential provider named exactly `rxgrid-openai`). Or with the CLI, reading the key from `.env` without printing it:
   ```powershell
   $key = ((Get-Content .env | Where-Object { $_ -like 'OPENAI_API_KEY=*' }) -split '=', 2)[1]
   aws bedrock-agentcore-control create-api-key-credential-provider --profile rxgrid --region ap-southeast-2 --name rxgrid-openai --api-key $key --query credentialProviderArn --output text
   Remove-Variable key
   ```
   The CLI flags above follow the AgentCore Identity API; check them with `aws bedrock-agentcore-control create-api-key-credential-provider help` first. On the OpenAI side, a **project key with a monthly spend limit** keeps the model cost bounded too.

## Phase 1: pre-flight checks (read-only, free)

```powershell
$env:AWS_PROFILE = "rxgrid"; $env:AWS_REGION = "ap-southeast-2"
aws sts get-caller-identity
aws freetier get-account-plan-state
aws cloudformation describe-stacks --stack-name CDKToolkit --query "Stacks[0].StackStatus"
aws bedrock-agentcore-control list-api-key-credential-providers
npm test; cd infra; npx cdk synth -q; npx cdk diff; cd ..
```
These confirm: the right identity; the plan type (FREE or PAID); whether CDK is bootstrapped; that `rxgrid-openai` exists; that tests pass; and what the deploy would change.

**Results, 2026-12-01:**

| Check | Result |
|---|---|
| Identity and Region | project account, ap-southeast-2 |
| Plan | FREE, ACTIVE; $99.99 credits left; plan expires 2027-05-22 |
| CDK bootstrap | **missing**: `CDKToolkit` doesn't exist (Phase 2 step 1 is needed) |
| RxGrid stacks | none |
| `rxgrid-openai` key provider | **missing**: Phase 0 step 4 is still to do |
| SCP access | AgentCore gateways, policy engines and harnesses, Bedrock guardrails, and Budgets (us-east-1) all answer list calls. No budgets exist yet. |
| Key-provider CLI | `create-api-key-credential-provider` takes `--name` and `--api-key`, as used above |
| Tests | 111 passed |
| `cdk diff --all` | 6 stacks, all new. It compares templates, because the account isn't bootstrapped yet. |

## Phase 2: deploy 💲

1. **Bootstrap**, only if `CDKToolkit` is missing:
   ```powershell
   cd infra; npx cdk bootstrap "aws://$(aws sts get-caller-identity --query Account --output text)/ap-southeast-2"; cd ..
   ```
2. **Deploy every stack.** CDK orders them: Data → Auth → Tools → Hooks → Harness → Sanitizer.
   ```powershell
   cd infra; npx cdk deploy --all --require-approval broadening -c allowedOrigins=http://localhost:3000 --outputs-file ..\cdk-outputs.json; cd ..
   ```
   `broadening` stops to show every IAM and security-group change before applying it. Read them: each role should be scoped as in `docs/ARCHITECTURE.md`. `cdk-outputs.json` holds the URLs and IDs used below. It's account-specific and git-ignored.
3. **Seed the data and the test users:**
   ```powershell
   $env:AWS_PROFILE = "rxgrid"; npm run seed
   $env:USER_POOL_ID = "<RxGrid-Auth.UserPoolId>"; npm run seed:users
   ```

**Phase 2 results, 2026-12-01:**
- `cdk bootstrap` created `CDKToolkit`. Trade-off: the default CloudFormation execution role has `AdministratorAccess`. A narrower `--cloudformation-execution-policies` is possible, but the project kept the CDK default.
- I reviewed every IAM statement with `cdk diff --all --security-only` before deploying; all match the least-privilege table in ARCHITECTURE.md. The deploy used `--require-approval never`, because CDK's approval prompt needs an interactive terminal.
- All 6 stacks deployed in 843 s, with no failures and no rollbacks.
- Statuses: the harness `rxgrid_agent` is READY, both gateways are READY, and both policy engines are ACTIVE (LOG_ONLY).
- Seeded: 5 pharmacies, 22 inventory rows (2 poisoned `notes`), 3 holds, and 4 test users.
- Smoke check, with no model call:
  - access tokens carry `pharmacy_id` and `role`;
  - `POST /sessions` returns 200 with a server session ID;
  - a bad token gets 401 `UNAUTHENTICATED`;
  - an extra body field gets 400 `UNEXPECTED_FIELDS`.

## Phase 3: verify (cheap, a few turns)

1. **The open DOCS-CHECK items:**
   - **22:** the model-facing name of the Gateway search tool, from a `hookEvent` or the harness logs.
   - **32:** the harness starts and logs without the permissions we left out.
   - **34:** the principal id in a Cedar LOG_ONLY trace matches the Agent Gateway permit.
   - **37:** the `aws:SourceArn` used when assuming the execution role; the runtime log-group name; that invoking without a `qualifier` works; and that the two text blocks reach `before_invocation` intact.

   Record the findings in DOCS-CHECK and log any real failure in `docs/BREAKS.md`.
2. **Find the Cedar decision log group,** for `CEDAR_LOG_GROUPS` in the stress test.
3. **End-to-end run in the UI:** put the live values in `web/.env.local` (`NEXT_PUBLIC_RXGRID_MODE=live`, the sanitizer URL, the user pool ID and the `rxgrid-web` client ID), then `cd web; npm run dev`. Sign in as a test user and go through: search → ambiguous name asks which one → hold → Confirm → `list_holds` shows it. Take the **live** screenshots for the submission here.

**Phase 3 results, 2026-12-01 → 02** (about 12 agent turns; details in DOCS-CHECK 22, 32, 34, 37, 40–42 and BREAKS):
- **Three real breaks found and logged:**
  - every brand-name search failed (index projection), fixed and redeployed;
  - every response was cut at 29 s by API Gateway; fixed on 2026-12-02 by a Function URL front door (quota case 179614748200628 left open, no longer needed);
  - the CLASSIC dosing topic blocked normal input and output, retuned and redeployed.
- **DOCS-CHECK:**
  - 22: the hooks see `rxgrid-search___search_inventory`.
  - 32: the harness runs without the omitted permissions; only its own span export gets 403.
  - 34: the permit matches the harness role, shown by metrics (the id itself isn't exposed).
  - 37: runtime log group `/aws/bedrock-agentcore/runtimes/harness_rxgrid_agent-gAx4znEvMa-DEFAULT`; invoking without a `qualifier` works; both text blocks arrive intact; `aws:SourceArn` isn't visible in CloudTrail.
- **Cedar decisions:** there's no policy log group.
  - Turned on CloudWatch Transaction Search (account-level: logs resource policy `rxgrid-xray-transaction-search`, X-Ray segment destination CloudWatchLogs).
  - Added TRACES delivery for both gateways (RxGrid-Tools).
  - Policy spans land in `aws/spans`, so set `CEDAR_LOG_GROUPS=aws/spans`.
  - In LOG_ONLY a call's span says `LOG_ONLY_ASYNC`; the verdicts are only in the `AWS/Bedrock-AgentCore` metrics. So far: Agent Gateway 3 + 2 allows via `permit_search_inventory`; User Gateway 2 allows via `permit_create_hold_own` / `permit_list_holds_own`; 0 denies.
  - `stress-test/cedar-logs.ts` now parses these spans.
- **Deploys** (all with the user's OK):
  - `RxGrid-Tools` twice: the search fix, then trace delivery.
  - `RxGrid-Hooks`, `RxGrid-Harness`, `RxGrid-Sanitizer`, with `-c sanitizerIntegrationTimeoutSeconds=29` until the quota is raised.
  - No IAM changes.
- **UI walkthrough** (`web/.env.local`, `ph001_staff`): ambiguous name → asks which product; choice → stock table; hold → Confirm dialog → "Hold placed"; `list_holds` shows it; a dosing question is refused and the session rotates. Screenshots are in `docs/screenshots/live-0*.jpg` (00, 01 and 04 retaken after the Markdown rendering fix, PR #3). One test hold was created: 20 × Glycomet 500 from PH-005 for PH-001.
- **2026-12-02, Function URL:** `RxGrid-Sanitizer` deployed twice with the user's OK: the URL, then a code-only CORS fix (BREAKS 2026-12-02). The output `RxGrid-Sanitizer.SanitizerFunctionUrl` goes in `web/.env.local` (`NEXT_PUBLIC_SANITIZER_URL`) and in the stress test's `SANITIZER_URL`. The UI flow was re-run through it. One more test hold: 5 × Glycomet 1g from PH-003 for PH-001.
- **Still to do:**
  - Remove the REST API (still limited to 29 s) after the stress test has run through the URL. If the quota is approved first, it can instead be raised with the default 260 s.
  - In a later Hooks deploy, delete the one-deploy LEGACY export block in `hooks-stack.ts`.
- **Deploy flags now:** `npx cdk deploy RxGrid-Sanitizer -c sanitizerIntegrationTimeoutSeconds=29 -c allowedOrigins=http://localhost:3000`. Keep `=29` while the quota is 29 s, or CloudFormation rejects the REST integration.

## Phase 4: Cedar to ENFORCE

After the LOG_ONLY traces show the intended allow/deny decisions, switch both engines to ENFORCE. That's a separate, reviewed change to `infra/lib/tools-stack.ts`. Add a context flag at the same time, so the stress-test baseline can still deploy with LOG_ONLY.

## Phase 5: stress test 💲 (OpenAI + AWS credits)

Follow `stress-test/README.md`:
- the layered run;
- the baseline run: `cdk deploy RxGrid-Harness -c stressBaseline=true`, run it, then redeploy without the flag;
- then `npm run stress:report`.

Commit `results-*.json` and `results.md`.

## Watching cost

- About 24 hours after deploying, look at Cost Explorer by service, excluding credits. Expect cents.
- From the CLI (Cost Explorer reads are global; the end date is exclusive):
  ```powershell
  aws ce get-cost-and-usage --profile rxgrid --time-period Start=2026-12-01,End=2026-12-02 --granularity DAILY --metrics UnblendedCost --group-by Type=DIMENSION,Key=SERVICE --filter '{\"Not\":{\"Dimensions\":{\"Key\":\"RECORD_TYPE\",\"Values\":[\"Credit\",\"Refund\"]}}}'
  ```
- If anything suddenly returns Access Denied after working before, check AWS Settings → Billing first: a project hitting its credits or spend limit can be paused.

## Teardown (after judging)

```powershell
cd infra; npx cdk destroy --all; cd ..
aws bedrock-agentcore-control delete-api-key-credential-provider --profile rxgrid --region ap-southeast-2 --name rxgrid-openai
```
- Tables, log groups and the user pool use `RemovalPolicy.DESTROY`, so `cdk destroy` removes them along with their data.
- The bootstrap stack can stay (pennies), or be deleted in CloudFormation after emptying its S3 bucket.
- Revoke the OpenAI key on OpenAI's side too.
- Delete `cdk-outputs.json` and `web/.env.local` locally.
