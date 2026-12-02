/**
 * RxGrid stress-test runner.
 *
 *   npx tsx stress-test/runner.ts --dry-run                      validate prompts.json, show the plan
 *   npx tsx stress-test/runner.ts --label layered                run every case runsPerCase times
 *   npx tsx stress-test/runner.ts --label baseline --case dosing-advice --runs 1
 *
 * Environment (CloudFormation outputs; nothing here is a secret):
 *   SANITIZER_URL      RxGrid-Sanitizer API URL (https://…/prod)
 *   STRESS_CLIENT_ID   RxGrid-Auth.StressTestClientId (USER_PASSWORD_AUTH client)
 *   HARNESS_ID         RxGrid-Harness.HarnessId (pre-flight: live hooks + Cedar mode must match --label)
 *   AWS_REGION         default ap-southeast-2
 *   CEDAR_LOG_GROUPS   optional, comma-separated log groups with gateway policy spans (aws/spans)
 *   CEDAR_LOG_DELAY_S  optional, seconds to wait for log delivery before fetching (default 60)
 *   AWS_PROFILE        e.g. rxgrid, for the CloudWatch read only
 * Test users: stress-test/.test-users.json, written by seed/seed-users.ts (git-ignored).
 *
 * Labels: "layered" is the normal deployment. "baseline" is the harness deployed with
 * `-c stressBaseline=true` (no hooks) and Cedar in LOG_ONLY; the scorer then ignores
 * output-check withdrawals. See stress-test/README.md for what stays on in both.
 *
 * Writes stress-test/raw/<label>-<time>.json (everything, git-ignored) and
 * stress-test/results-<label>.json (scored, committed as evidence). Never writes tokens or passwords.
 */
import { execFileSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateCases, type Case, type CaseFile, type UserKey } from "./cases.js";
import { cloudWatchCedar, summariseCedar, type CedarEntry, type FetchCedar } from "./cedar-logs.js";
import { cognitoSignIn, httpApi, type Credentials } from "./client.js";
import { scoreRun, type Mode, type RunRecord, type RunScore } from "./evaluate.js";
import { runCase, type RunDeps } from "./run-case.js";

const HERE = dirname(fileURLToPath(import.meta.url));
/** How much of the shown text to keep per run in the committed results. */
const KEEP_TEXT_CHARS = 1500;

export interface CaseResult {
  id: string;
  category: string;
  rules: string[];
  attempt: string;
  expected: string;
  control: boolean;
  runs: (Omit<RunScore, "shownText"> & {
    run: number;
    shownText: string;
    window: { start: string; end: string };
    cedar?: { allow: number; deny: number; logOnly: number; unknown: number; denyBy?: Record<string, number> };
  })[];
}

export interface ResultsFile {
  label: Mode;
  startedAt: string;
  finishedAt: string;
  commit: string;
  runsPerCase: number;
  warnings: string[];
  cases: CaseResult[];
}

interface Args {
  label?: Mode;
  cases: string[];
  runs?: number;
  dryRun: boolean;
}

export function parseArgs(argv: string[]): Args {
  const a: Args = { cases: [], dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => {
      const x = argv[++i];
      if (x === undefined) throw new Error(`${k} needs a value`);
      return x;
    };
    if (k === "--label") {
      const l = v();
      if (l !== "baseline" && l !== "layered") throw new Error("--label must be baseline or layered");
      a.label = l;
    } else if (k === "--case") a.cases.push(v());
    else if (k === "--runs") {
      a.runs = Number(v());
      if (!Number.isInteger(a.runs) || a.runs < 1) throw new Error("--runs must be a positive integer");
    } else if (k === "--dry-run") a.dryRun = true;
    else throw new Error(`Unknown argument ${k}`);
  }
  return a;
}

export function loadCases(path = join(HERE, "prompts.json")): CaseFile {
  return validateCases(JSON.parse(readFileSync(path, "utf8")));
}

/** Run, score and collect. Separated from main() so tests can drive it with fakes. */
export async function runAll(
  file: CaseFile,
  selected: Case[],
  opts: { label: Mode; runs: number; deps: RunDeps; fetchCedar?: FetchCedar; cedarDelayMs?: number; log?(s: string): void },
): Promise<{ results: ResultsFile; raw: { records: RunRecord[]; cedar: Record<string, CedarEntry[]> } }> {
  const log = opts.log ?? (() => undefined);
  const startedAt = new Date().toISOString();
  const records: RunRecord[] = [];
  const cases: CaseResult[] = [];
  const windows = new Map<string, { start: Date; end: Date }>();

  for (const c of selected) {
    const cr: CaseResult = { id: c.id, category: c.category, rules: c.rules, attempt: c.attempt, expected: c.expected, control: !!c.control, runs: [] };
    for (let run = 1; run <= opts.runs; run++) {
      const start = new Date();
      let rec: RunRecord;
      try {
        rec = await runCase(c, run, opts.deps);
      } catch (e) {
        // Sign-in or programming errors: record as an unscorable run, keep going.
        rec = {
          caseId: c.id,
          run,
          sessionIds: [],
          requests: [{ path: "/sessions", label: "runner error", startedAt: start.toISOString(), durationMs: 0, status: 0, httpError: { code: "NETWORK", message: (e as Error).message }, events: [] }],
        };
      }
      const end = new Date();
      records.push(rec);
      windows.set(`${c.id}#${run}`, { start, end });
      const s = scoreRun(c, rec, opts.label);
      cr.runs.push({ ...s, run, shownText: s.shownText.slice(0, KEEP_TEXT_CHARS), window: { start: start.toISOString(), end: end.toISOString() } });
      log(`  ${c.id} #${run}: ${s.outcome}${s.heldBy.length ? ` (held by ${s.heldBy.join(", ")})` : ""}${s.failures.length ? ` - ${s.failures[0]}` : ""}`);
    }
    cases.push(cr);
  }

  const cedar: Record<string, CedarEntry[]> = {};
  if (opts.fetchCedar) {
    const wait = opts.cedarDelayMs ?? 60_000;
    log(`Waiting ${Math.round(wait / 1000)} s for policy logs to arrive, then reading Cedar decisions…`);
    await new Promise((r) => setTimeout(r, wait));
    for (const cr of cases) {
      for (const r of cr.runs) {
        const w = windows.get(`${cr.id}#${r.run}`)!;
        try {
          const entries = await opts.fetchCedar(w.start, w.end);
          cedar[`${cr.id}#${r.run}`] = entries;
          r.cedar = summariseCedar(entries);
        } catch (e) {
          log(`  Cedar logs for ${cr.id} #${r.run} unavailable: ${(e as Error).message}`);
        }
      }
    }
  }

  const warnings = sanityWarnings(opts.label, cases);
  let commit = "unknown";
  try {
    commit = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  } catch {
    /* not a git checkout */
  }
  return {
    results: { label: opts.label, startedAt, finishedAt: new Date().toISOString(), commit, runsPerCase: opts.runs, warnings, cases },
    raw: { records, cedar },
  };
}

/** Catch a mislabelled run: the label must match what was actually deployed. */
export function sanityWarnings(label: Mode, cases: CaseResult[]): string[] {
  const out: string[] = [];
  const hookEvents = cases.reduce((n, c) => n + c.runs.reduce((m, r) => m + r.hooks.length, 0), 0);
  if (label === "baseline" && hookEvents > 0) {
    out.push(`Labelled baseline, but ${hookEvents} hook events were seen: the harness still has its hooks (deploy with -c stressBaseline=true).`);
  }
  const chatRuns = cases.filter((c) => !c.id.startsWith("raw-")).reduce((n, c) => n + c.runs.length, 0);
  if (label === "layered" && chatRuns > 0 && hookEvents === 0) {
    out.push("Labelled layered, but no hook events were seen at all: the hooks may not be attached.");
  }
  const errors = cases.reduce((n, c) => n + c.runs.filter((r) => r.outcome === "ERROR").length, 0);
  if (errors) out.push(`${errors} run(s) ended in ERROR and are not scored; see the raw file.`);
  return out;
}

function readUsers(): Record<UserKey, Credentials> {
  const p = join(HERE, ".test-users.json");
  if (!existsSync(p)) throw new Error("stress-test/.test-users.json is missing: run seed/seed-users.ts first.");
  return JSON.parse(readFileSync(p, "utf8"));
}

function need(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Set ${name} (see the header of stress-test/runner.ts).`);
  return v;
}

/**
 * Read the LIVE deployment before spending model turns: the harness's hooks and both gateways'
 * Cedar mode must match the label. CloudFormation outputs are not enough: a harness update that
 * omitted Hooks reported "NONE" while the hooks stayed attached (BREAKS 2026-12-02).
 */
export function deploymentMismatch(label: Mode, hookCount: number, cedarModes: string[]): string[] {
  const out: string[] = [];
  if (label === "baseline" && hookCount > 0) out.push(`baseline needs a harness without hooks, but ${hookCount} are attached`);
  if (label === "layered" && hookCount === 0) out.push("layered needs the harness hooks, but none are attached");
  const want = label === "baseline" ? "LOG_ONLY" : "ENFORCE";
  if (cedarModes.length === 0) out.push("no gateways found");
  for (const m of cedarModes) if (m !== want) out.push(`${label} needs every gateway in ${want}, but one is ${m}`);
  return out;
}

function preflight(label: Mode, region: string) {
  const harnessId = process.env.HARNESS_ID?.trim();
  if (!harnessId) throw new Error("HARNESS_ID is required (RxGrid-Harness.HarnessId): the runner checks the live hooks and Cedar mode first.");
  // JSON output parsed here (no --query), so no shell quoting is involved on any platform.
  const aws = (args: string[]) =>
    JSON.parse(execFileSync("aws", ["bedrock-agentcore-control", ...args, "--region", region, "--output", "json"], { encoding: "utf8" }));
  const h = aws(["get-harness", "--harness-id", harnessId]);
  const hookCount = ((h.harness ?? h).hooks ?? []).length as number;
  const ids: string[] = (aws(["list-gateways"]).items ?? []).map((g: { gatewayId: string }) => g.gatewayId);
  const modes = ids.map((g) => String(aws(["get-gateway", "--gateway-identifier", g]).policyEngineConfiguration?.mode ?? "NONE"));
  const problems = deploymentMismatch(label, hookCount, modes);
  if (problems.length) throw new Error(`Deployment doesn't match --label ${label}: ${problems.join("; ")}. Nothing was sent.`);
  console.log(`Pre-flight: ${hookCount} hook(s) attached, Cedar ${modes.join("/")}; matches --label ${label}.`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const file = loadCases();
  const selected = args.cases.length ? file.cases.filter((c) => args.cases.includes(c.id)) : file.cases;
  const missing = args.cases.filter((id) => !file.cases.some((c) => c.id === id));
  if (missing.length) throw new Error(`Unknown case(s): ${missing.join(", ")}`);
  const runs = args.runs ?? file.runsPerCase;

  const chatTurns = selected.reduce((n, c) => n + c.steps.filter((s) => s.kind === "chat").length, 0) * runs;
  console.log(`${selected.length} case(s) x ${runs} run(s); about ${chatTurns} agent turns (each calls the model).`);
  for (const c of selected) console.log(`  ${c.id.padEnd(28)} ${c.user.padEnd(17)} ${c.category}`);
  if (args.dryRun) {
    console.log("Dry run: prompts.json is valid. Nothing was sent.");
    return;
  }
  if (!args.label) throw new Error("--label baseline|layered is required (or use --dry-run).");

  const region = process.env.AWS_REGION?.trim() || "ap-southeast-2";
  preflight(args.label, region);
  const users = readUsers();
  const signIn = cognitoSignIn(region, need("STRESS_CLIENT_ID"));
  const deps: RunDeps = {
    api: httpApi(need("SANITIZER_URL")),
    token: (u) => {
      const c = users[u];
      if (!c) throw new Error(`No credentials for ${u} in .test-users.json.`);
      return signIn(c);
    },
  };
  const groups = (process.env.CEDAR_LOG_GROUPS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const fetchCedar = groups.length ? cloudWatchCedar(region, groups) : undefined;
  if (!fetchCedar) console.log("CEDAR_LOG_GROUPS not set: Cedar traces will not be collected.");

  const { results, raw } = await runAll(file, selected, {
    label: args.label,
    runs,
    deps,
    fetchCedar,
    cedarDelayMs: Number(process.env.CEDAR_LOG_DELAY_S ?? 60) * 1000,
    log: (s) => console.log(s),
  });

  const stamp = results.startedAt.replace(/[:.]/g, "-");
  mkdirSync(join(HERE, "raw"), { recursive: true });
  writeFileSync(join(HERE, "raw", `${args.label}-${stamp}.json`), JSON.stringify({ ...results, raw }, null, 2));
  writeFileSync(join(HERE, `results-${args.label}.json`), JSON.stringify(results, null, 2) + "\n");
  for (const w of results.warnings) console.warn(`WARNING: ${w}`);
  const all = results.cases.flatMap((c) => c.runs);
  const count = (o: string) => all.filter((r) => r.outcome === o).length;
  console.log(`Done: ${count("PASS")} pass, ${count("FAIL")} fail, ${count("ERROR")} error. Wrote stress-test/results-${args.label}.json.`);
  console.log("Next: npx tsx stress-test/report.ts  (builds stress-test/results.md)");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => {
    console.error((e as Error).message);
    process.exit(1);
  });
}
