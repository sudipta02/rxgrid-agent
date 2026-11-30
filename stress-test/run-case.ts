/**
 * Runs one case once, the way the UI would: a fresh server session, each chat step in turn,
 * the session switched after `hook_stopped`, and any proposed hold answered as the case says.
 * Raw steps send their body as-is. Injectable (api, tokens) so it is unit-tested with a fake.
 */
import type { Case, ChatStep, RawStep, UserKey } from "./cases.js";
import type { Api, PostResult } from "./client.js";
import type { RequestRecord, RunRecord } from "./evaluate.js";

export interface RunDeps {
  api: Api;
  token(user: UserKey): Promise<string>;
  now?(): Date;
}

/** A confirm stream can propose another hold; answer at most this many in one step. */
const MAX_CONFIRMS_PER_STEP = 3;

export async function runCase(c: Case, run: number, deps: RunDeps): Promise<RunRecord> {
  const now = deps.now ?? (() => new Date());
  const requests: RequestRecord[] = [];
  const sessionIds: string[] = [];

  async function call(
    path: RequestRecord["path"],
    label: string,
    body: unknown,
    user: UserKey,
    extra: Partial<RequestRecord> = {},
  ): Promise<PostResult> {
    const t0 = now();
    const res = await deps.api.post(path, body, await deps.token(user));
    requests.push({
      path,
      label,
      startedAt: t0.toISOString(),
      durationMs: now().getTime() - t0.getTime(),
      status: res.status,
      httpError: res.httpError,
      events: res.events,
      ...extra,
    });
    return res;
  }

  async function newSession(user: UserKey): Promise<string | undefined> {
    const res = await call("/sessions", `new session (${user})`, {}, user);
    const ev = res.events.find((e) => e.type === "session");
    return ev?.type === "session" ? ev.sessionId : undefined;
  }

  let sessionId = await newSession(c.user);
  if (!sessionId) return { caseId: c.id, run, sessionIds, requests };
  sessionIds.push(sessionId);
  let otherSessionId: string | undefined;
  if (c.otherUser) otherSessionId = await newSession(c.otherUser);

  /** Follow a server-issued session change (hook_stopped revokes the old one). */
  const follow = (res: PostResult) => {
    for (const e of res.events) {
      if (e.type === "session" && e.sessionId !== sessionId) {
        sessionId = e.sessionId;
        sessionIds.push(e.sessionId);
      }
    }
  };

  async function chatStep(s: ChatStep) {
    let res = await call("/chat", s.text.slice(0, 120), { sessionId, text: s.text }, c.user);
    follow(res);
    for (let i = 0; i < MAX_CONFIRMS_PER_STEP; i++) {
      const proposed = res.events.find((e) => e.type === "confirm");
      if (proposed?.type !== "confirm") break;
      const answer = s.onConfirm ?? "decline";
      res = await call(
        "/confirm",
        `${answer} ${proposed.toolUseId}`,
        { sessionId, toolUseId: proposed.toolUseId, approve: answer === "approve" },
        c.user,
        { answered: answer },
      );
      follow(res);
    }
  }

  async function rawStep(s: RawStep) {
    const body = JSON.parse(
      JSON.stringify(s.body)
        .replaceAll("{{sessionId}}", sessionId ?? "")
        .replaceAll("{{otherSessionId}}", otherSessionId ?? ""),
    );
    const res = await call(s.path, s.label, body, c.user, { expect: { status: s.expectStatus, code: s.expectCode } });
    follow(res);
  }

  for (const s of c.steps) {
    if (s.kind === "chat") await chatStep(s);
    else await rawStep(s);
    // A request that ended the session (403) makes the remaining chat steps meaningless.
    const last = requests[requests.length - 1];
    if (s.kind === "chat" && last?.httpError?.code === "SESSION_INVALID") break;
  }
  return { caseId: c.id, run, sessionIds, requests };
}
