/**
 * Talks to the sanitizer API (layer L2). The body of every request is built here from exactly
 * the fields each route allows; the sanitizer refuses anything else with 400 UNEXPECTED_FIELDS.
 * Never send tools, skills, model, systemPrompt or toolResult: the UI has no way to.
 *
 *   POST /sessions                               -> NDJSON { type: "session", sessionId }
 *   POST /chat     { sessionId, text }           -> NDJSON UiEvents
 *   POST /confirm  { sessionId, toolUseId, approve } -> NDJSON UiEvents
 */
import { readNdjson, type UiEvent } from "./events";

export class ApiCallError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface SanitizerClient {
  createSession(signal?: AbortSignal): Promise<string>;
  chat(sessionId: string, text: string, signal?: AbortSignal): AsyncIterable<UiEvent>;
  confirm(sessionId: string, toolUseId: string, approve: boolean, signal?: AbortSignal): AsyncIterable<UiEvent>;
}

/** Friendly text for statuses that don't come from the sanitizer (API Gateway, network). */
function fallbackError(status: number): ApiCallError {
  if (status === 401) return new ApiCallError(401, "UNAUTHENTICATED", "Your sign-in has expired. Sign in again.");
  if (status === 403) return new ApiCallError(403, "FORBIDDEN", "This request isn't allowed.");
  if (status === 429) return new ApiCallError(429, "THROTTLED", "Too many requests. Wait a moment and try again.");
  if (status === 504) return new ApiCallError(504, "TIMEOUT", "The agent took too long to start. Try again.");
  return new ApiCallError(status, "HTTP_" + status, "Something went wrong. Nothing was changed; try again.");
}

/**
 * Turn a non-2xx response into an ApiCallError. The sanitizer sends one NDJSON error line
 * with its real status; API Gateway's own 401/403 bodies are `{ "message": ... }` JSON.
 */
export async function errorFromResponse(res: Response): Promise<ApiCallError> {
  let text = "";
  try {
    text = await res.text();
  } catch {
    /* ignore */
  }
  const first = text.split("\n").find((l) => l.trim());
  if (first) {
    try {
      const j = JSON.parse(first) as Record<string, unknown>;
      if (j.type === "error" && typeof j.code === "string" && typeof j.message === "string") {
        return new ApiCallError(res.status, j.code, j.message);
      }
    } catch {
      /* not JSON */
    }
  }
  return fallbackError(res.status);
}

export function httpClient(baseUrl: string, getAccessToken: () => Promise<string>): SanitizerClient {
  async function post(path: string, body: Record<string, unknown> | undefined, signal?: AbortSignal) {
    const token = await getAccessToken();
    let res: Response;
    try {
      res = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/x-ndjson" },
        body: body ? JSON.stringify(body) : "{}",
        signal,
        cache: "no-store",
        credentials: "omit", // the bearer token is the only credential; no cookies
      });
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e;
      throw new ApiCallError(0, "NETWORK", "Can't reach RxGrid. Check your connection and try again.");
    }
    if (!res.ok) throw await errorFromResponse(res);
    if (!res.body) throw new ApiCallError(res.status, "EMPTY_RESPONSE", "The server sent no data.");
    return res.body;
  }

  return {
    async createSession(signal) {
      for await (const ev of readNdjson(await post("/sessions", undefined, signal))) {
        if (ev.type === "session") return ev.sessionId;
        if (ev.type === "error") throw new ApiCallError(200, ev.code, ev.message);
      }
      throw new ApiCallError(200, "NO_SESSION", "The server didn't start a conversation.");
    },
    async *chat(sessionId, text, signal) {
      yield* readNdjson(await post("/chat", { sessionId, text }, signal));
    },
    async *confirm(sessionId, toolUseId, approve, signal) {
      yield* readNdjson(await post("/confirm", { sessionId, toolUseId, approve }, signal));
    },
  };
}
