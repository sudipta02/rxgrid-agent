import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const here = path.dirname(fileURLToPath(import.meta.url));
const dev = process.env.NODE_ENV !== "production";

/**
 * Security headers. The access token lives in sessionStorage, so the main risk is injected
 * script: connect-src limits where any script on the page can send data to the sanitizer
 * API and Cognito. script-src needs 'unsafe-inline' because Next's bootstrap is inline
 * (no nonce setup in this pass); dev also needs 'unsafe-eval' and the HMR websocket.
 */
function csp(): string {
  const sanitizer = process.env.NEXT_PUBLIC_SANITIZER_URL ? new URL(process.env.NEXT_PUBLIC_SANITIZER_URL).origin : "";
  const region = process.env.NEXT_PUBLIC_AWS_REGION || "ap-southeast-2";
  const connect = ["'self'", sanitizer, `https://cognito-idp.${region}.amazonaws.com`, dev ? "ws://localhost:*" : ""];
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    `connect-src ${connect.filter(Boolean).join(" ")}`,
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; ");
}

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // web/ is its own npm package inside the repo: don't infer the root from the repo lockfile.
  turbopack: { root: here },
  outputFileTracingRoot: here,
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: csp() },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
};

export default config;
