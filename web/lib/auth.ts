"use client";
/**
 * Sign-in (layer L1, client side). Live mode uses Amplify v6 Auth against the `rxgrid-web`
 * app client: a public client (no secret) with USER_SRP_AUTH only, so the password never
 * leaves the browser. The ACCESS token is what the sanitizer's Cognito authorizer accepts.
 *
 * Tokens are kept in sessionStorage, not Amplify's default localStorage: they disappear when
 * the tab closes and aren't shared across tabs. Any script running on the page could still
 * read them (XSS), which is why next.config.ts sets a Content-Security-Policy.
 *
 * The pharmacy and role shown in the header are read from the access token for display only.
 * The UI never sends them anywhere: the sanitizer and the Lambdas take them from the verified
 * token.
 */
import { Amplify } from "aws-amplify";
import { confirmSignIn, fetchAuthSession, getCurrentUser, signIn, signOut } from "aws-amplify/auth";
import { cognitoUserPoolsTokenProvider } from "aws-amplify/auth/cognito";
import { sessionStorage } from "aws-amplify/utils";
import type { LiveConfig } from "./config";
import type { MockUser } from "./mock-client";

export interface SignedInUser {
  email: string;
  pharmacyId?: string;
  role?: string;
}

export type SignInStep =
  | { kind: "done"; user: SignedInUser }
  /** Admin-created users must set a new password on first sign-in. */
  | { kind: "new_password" }
  | { kind: "totp" }
  | { kind: "unsupported"; step: string };

export interface AuthClient {
  current(): Promise<SignedInUser | null>;
  signIn(email: string, password: string): Promise<SignInStep>;
  /** Answer the step `signIn` returned (new password or TOTP code). */
  respond(answer: string): Promise<SignInStep>;
  signOut(): Promise<void>;
  accessToken(): Promise<string>;
}

let configured = false;

export function cognitoAuth(cfg: LiveConfig): AuthClient {
  if (!configured) {
    Amplify.configure({ Auth: { Cognito: { userPoolId: cfg.userPoolId, userPoolClientId: cfg.userPoolClientId } } });
    cognitoUserPoolsTokenProvider.setKeyValueStorage(sessionStorage);
    configured = true;
  }

  async function user(): Promise<SignedInUser | null> {
    try {
      const [{ signInDetails, username }, session] = await Promise.all([getCurrentUser(), fetchAuthSession()]);
      const claims = session.tokens?.accessToken.payload ?? {};
      return {
        email: signInDetails?.loginId ?? username,
        pharmacyId: typeof claims.pharmacy_id === "string" ? claims.pharmacy_id : undefined,
        role: typeof claims.role === "string" ? claims.role : undefined,
      };
    } catch {
      return null;
    }
  }

  async function next(r: { isSignedIn: boolean; nextStep: { signInStep: string } }): Promise<SignInStep> {
    if (r.isSignedIn || r.nextStep.signInStep === "DONE") {
      const u = await user();
      if (!u) return { kind: "unsupported", step: "NO_SESSION" };
      return { kind: "done", user: u };
    }
    switch (r.nextStep.signInStep) {
      case "CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED":
        return { kind: "new_password" };
      case "CONFIRM_SIGN_IN_WITH_TOTP_CODE":
        return { kind: "totp" };
      default:
        return { kind: "unsupported", step: r.nextStep.signInStep };
    }
  }

  return {
    current: user,
    async signIn(email, password) {
      // A stale session from another user in this tab would make signIn throw.
      await signOut().catch(() => undefined);
      return next(await signIn({ username: email, password, options: { authFlowType: "USER_SRP_AUTH" } }));
    },
    async respond(answer) {
      return next(await confirmSignIn({ challengeResponse: answer }));
    },
    async signOut() {
      await signOut();
    },
    async accessToken() {
      const t = (await fetchAuthSession()).tokens?.accessToken; // refreshes when expired
      if (!t) throw new Error("Not signed in.");
      return t.toString();
    },
  };
}

/** MOCK MODE: pick a demo user; no password, no network. */
export function mockAuth(users: MockUser[]): AuthClient & { signInAs(u: MockUser): SignedInUser } {
  let current: SignedInUser | null = null;
  return {
    async current() {
      return current;
    },
    signInAs(u) {
      current = { email: u.email, pharmacyId: u.pharmacy_id, role: u.role };
      return current;
    },
    async signIn(email) {
      const u = users.find((x) => x.email === email);
      if (!u) return { kind: "unsupported", step: "UNKNOWN_MOCK_USER" };
      return { kind: "done", user: this.signInAs(u) };
    },
    async respond() {
      return { kind: "unsupported", step: "MOCK" };
    },
    async signOut() {
      current = null;
    },
    async accessToken() {
      return "mock-access-token";
    },
  };
}
