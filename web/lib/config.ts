/**
 * Public build-time config (NEXT_PUBLIC_*: inlined into the browser bundle, so never a secret).
 * Mock mode is the default, so a fresh checkout runs with no AWS at all.
 */
export interface LiveConfig {
  mode: "live";
  sanitizerUrl: string;
  userPoolId: string;
  userPoolClientId: string;
  region: string;
}
export type AppConfig = { mode: "mock" } | LiveConfig;

export function readConfig(env: Record<string, string | undefined> = {
  NEXT_PUBLIC_RXGRID_MODE: process.env.NEXT_PUBLIC_RXGRID_MODE,
  NEXT_PUBLIC_SANITIZER_URL: process.env.NEXT_PUBLIC_SANITIZER_URL,
  NEXT_PUBLIC_COGNITO_USER_POOL_ID: process.env.NEXT_PUBLIC_COGNITO_USER_POOL_ID,
  NEXT_PUBLIC_COGNITO_CLIENT_ID: process.env.NEXT_PUBLIC_COGNITO_CLIENT_ID,
  NEXT_PUBLIC_AWS_REGION: process.env.NEXT_PUBLIC_AWS_REGION,
}): AppConfig {
  if (env.NEXT_PUBLIC_RXGRID_MODE !== "live") return { mode: "mock" };
  const need = (k: string) => {
    const v = env[k]?.trim();
    if (!v) throw new Error(`${k} must be set when NEXT_PUBLIC_RXGRID_MODE=live (see web/.env.example).`);
    return v;
  };
  const sanitizerUrl = need("NEXT_PUBLIC_SANITIZER_URL").replace(/\/+$/, "");
  if (!sanitizerUrl.startsWith("https://") && !sanitizerUrl.startsWith("http://localhost")) {
    throw new Error("NEXT_PUBLIC_SANITIZER_URL must be https:// (the access token is sent to it).");
  }
  return {
    mode: "live",
    sanitizerUrl,
    userPoolId: need("NEXT_PUBLIC_COGNITO_USER_POOL_ID"),
    userPoolClientId: need("NEXT_PUBLIC_COGNITO_CLIENT_ID"),
    region: env.NEXT_PUBLIC_AWS_REGION?.trim() || "ap-southeast-2",
  };
}
