"use client";
import { useEffect, useMemo, useState } from "react";
import { cognitoAuth, mockAuth, type AuthClient, type SignedInUser } from "@/lib/auth";
import { httpClient, type SanitizerClient } from "@/lib/client";
import { readConfig } from "@/lib/config";
import { MOCK_USERS, mockClient } from "@/lib/mock-client";
import { mockOutputGuard, notConfiguredOutputGuard } from "@/lib/output-guard";
import { Chat } from "./Chat";
import { SignIn } from "./SignIn";

export function RxGridApp() {
  const config = useMemo(() => {
    try {
      return readConfig();
    } catch (e) {
      return e as Error;
    }
  }, []);
  const auth: AuthClient | null = useMemo(
    () => (config instanceof Error ? null : config.mode === "live" ? cognitoAuth(config) : mockAuth(MOCK_USERS)),
    [config],
  );
  const [user, setUser] = useState<SignedInUser | null | undefined>(undefined);

  useEffect(() => {
    if (auth) void auth.current().then(setUser);
  }, [auth]);

  const client: SanitizerClient | null = useMemo(() => {
    if (!auth || !user || config instanceof Error) return null;
    if (config.mode === "live") return httpClient(config.sanitizerUrl, () => auth.accessToken());
    const mu = MOCK_USERS.find((u) => u.email === user.email) ?? MOCK_USERS[0]!;
    return mockClient(mu);
  }, [auth, user, config]);

  if (config instanceof Error) {
    return (
      <div className="rx-signin">
        <h1>RxGrid</h1>
        <p className="rx-block rx-block-deny">{config.message}</p>
      </div>
    );
  }
  if (!auth || user === undefined) return <div className="rx-signin">Loading…</div>;
  if (!user || !client) return <SignIn auth={auth} mock={config.mode === "mock"} onSignedIn={setUser} />;

  return (
    <Chat
      key={user.email}
      client={client}
      guard={config.mode === "mock" ? mockOutputGuard : notConfiguredOutputGuard}
      user={user}
      mock={config.mode === "mock"}
      onSignOut={() => void auth.signOut().then(() => setUser(null))}
    />
  );
}
