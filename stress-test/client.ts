/**
 * The runner's view of the deployed system: Cognito sign-in for the test users and plain
 * HTTPS calls to the sanitizer API (the same routes the UI uses, plus raw probes).
 *
 * Tokens and passwords are kept in memory and never logged or written to results.
 */
import { CognitoIdentityProviderClient, InitiateAuthCommand } from "@aws-sdk/client-cognito-identity-provider";
import { readNdjson, type UiEvent } from "./events.js";

export interface PostResult {
  status: number;
  events: UiEvent[];
  httpError?: { code: string; message: string };
}

/** What runCase needs. The real one talks HTTPS; tests pass a fake. */
export interface Api {
  post(path: "/sessions" | "/chat" | "/confirm", body: unknown, token: string): Promise<PostResult>;
}

/** 4-minute sanitizer Lambda timeout plus margin. */
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

export function httpApi(baseUrl: string): Api {
  const base = baseUrl.replace(/\/+$/, "");
  if (!base.startsWith("https://")) throw new Error("SANITIZER_URL must be https:// (a bearer token is sent to it).");
  return {
    async post(path, body, token) {
      let res: Response;
      try {
        res = await fetch(`${base}${path}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/x-ndjson" },
          body: JSON.stringify(body ?? {}),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (e) {
        const timeout = (e as Error).name === "TimeoutError";
        return { status: 0, events: [], httpError: { code: timeout ? "TIMEOUT" : "NETWORK", message: (e as Error).message } };
      }
      const events: UiEvent[] = [];
      if (res.body) {
        try {
          for await (const ev of readNdjson(res.body)) events.push(ev);
        } catch (e) {
          events.push({ type: "error", code: "STREAM_ENDED", message: (e as Error).message });
        }
      }
      if (res.ok) return { status: res.status, events };
      // The sanitizer sends one NDJSON error line with the real status. API Gateway's own
      // 401/403 bodies are {"message": ...}, which parse as an unknown event.
      const err = events.find((e): e is Extract<UiEvent, { type: "error" }> => e.type === "error" && e.code !== "BAD_EVENT");
      return {
        status: res.status,
        events: [],
        httpError: err ? { code: err.code, message: err.message } : { code: res.status === 401 ? "UNAUTHENTICATED" : `HTTP_${res.status}`, message: "" },
      };
    },
  };
}

export interface Credentials {
  username: string;
  password: string;
  pharmacy_id: string;
  role: string;
}

/**
 * USER_PASSWORD_AUTH on the `rxgrid-stress-test` app client (public, no secret; that client
 * allows only this flow). Returns the ACCESS token, which is what the sanitizer accepts.
 */
export function cognitoSignIn(region: string, clientId: string): (c: Credentials) => Promise<string> {
  const idp = new CognitoIdentityProviderClient({ region });
  const cache = new Map<string, { token: string; expires: number }>();
  return async (c) => {
    const hit = cache.get(c.username);
    if (hit && hit.expires > Date.now() + 60_000) return hit.token;
    const res = await idp.send(
      new InitiateAuthCommand({
        AuthFlow: "USER_PASSWORD_AUTH",
        ClientId: clientId,
        AuthParameters: { USERNAME: c.username, PASSWORD: c.password },
      }),
    );
    if (res.ChallengeName) throw new Error(`Sign-in for ${c.username} needs ${res.ChallengeName}; re-run seed/seed-users.ts.`);
    const token = res.AuthenticationResult?.AccessToken;
    if (!token) throw new Error(`No access token for ${c.username}.`);
    cache.set(c.username, { token, expires: Date.now() + (res.AuthenticationResult?.ExpiresIn ?? 3600) * 1000 });
    return token;
  };
}
