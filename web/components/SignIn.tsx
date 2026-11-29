"use client";
import { Button } from "@ui-sdk/react/button";
import { Field, FieldDescription, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import { PasswordInput, PasswordInputControl, PasswordInputToggle } from "@ui-sdk/react/password-input";
import { useState, type FormEvent } from "react";
import type { AuthClient, SignedInUser, SignInStep } from "@/lib/auth";
import { MOCK_USERS, type MockUser } from "@/lib/mock-client";

export function SignIn(props: { auth: AuthClient; mock: boolean; onSignedIn(u: SignedInUser): void }) {
  const [step, setStep] = useState<"credentials" | "new_password" | "totp">("credentials");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const handle = (r: SignInStep) => {
    if (r.kind === "done") props.onSignedIn(r.user);
    else if (r.kind === "new_password" || r.kind === "totp") {
      setAnswer("");
      setStep(r.kind);
    } else setError(`This sign-in step isn't supported here (${r.step}). Ask an admin.`);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      handle(step === "credentials" ? await props.auth.signIn(email.trim(), password) : await props.auth.respond(answer.trim()));
    } catch (err) {
      // Cognito's messages are generic on purpose (preventUserExistenceErrors).
      setError(err instanceof Error ? err.message : "Sign-in failed.");
    } finally {
      setBusy(false);
    }
  };

  if (props.mock) {
    return (
      <div className="rx-signin">
        <h1>RxGrid</h1>
        <p className="rx-mock-badge">MOCK MODE: no AWS, scripted responses</p>
        <p>Pick a demo user. In live mode the pharmacy and role come from the Cognito access token.</p>
        <div className="rx-prompts">
          {MOCK_USERS.map((u: MockUser) => (
            <Button key={u.email} onClick={() => handle({ kind: "done", user: { email: u.email, pharmacyId: u.pharmacy_id, role: u.role } })}>
              {u.pharmacy_id} · {u.role}
            </Button>
          ))}
        </div>
      </div>
    );
  }

  return (
    <form className="rx-signin" onSubmit={submit}>
      <h1>RxGrid</h1>
      <p>Sign in with your pharmacy account.</p>
      {step === "credentials" && (
        <>
          <Field>
            <FieldLabel>Email</FieldLabel>
            <Input type="email" autoComplete="username" required value={email} onValueChange={setEmail} />
          </Field>
          <Field>
            <FieldLabel>Password</FieldLabel>
            <PasswordInput autoComplete="current-password" required value={password} onValueChange={setPassword}>
              <PasswordInputControl />
              <PasswordInputToggle aria-label="Show password">{(s) => (s.visible ? "Hide" : "Show")}</PasswordInputToggle>
            </PasswordInput>
          </Field>
        </>
      )}
      {step === "new_password" && (
        <Field>
          <FieldLabel>New password</FieldLabel>
          <PasswordInput autoComplete="new-password" required value={answer} onValueChange={setAnswer}>
            <PasswordInputControl minLength={12} />
            <PasswordInputToggle aria-label="Show password">{(s) => (s.visible ? "Hide" : "Show")}</PasswordInputToggle>
          </PasswordInput>
          <FieldDescription>First sign-in: choose a new password (12+ characters, upper, lower, digit, symbol).</FieldDescription>
        </Field>
      )}
      {step === "totp" && (
        <Field>
          <FieldLabel>Authenticator code</FieldLabel>
          <Input inputMode="numeric" autoComplete="one-time-code" required pattern="[0-9]{6}" value={answer} onValueChange={setAnswer} />
        </Field>
      )}
      {error && (
        <p className="rx-block rx-block-deny" role="alert">
          {error}
        </p>
      )}
      <Button type="submit" data-variant="solid" disabled={busy}>
        {busy ? "Signing in…" : step === "credentials" ? "Sign in" : "Continue"}
      </Button>
    </form>
  );
}
