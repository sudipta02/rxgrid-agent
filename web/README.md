# RxGrid web UI

Next.js chat UI for the RxGrid stock-transfer agent. It talks only to the sanitizer API, never
to a model. Design and security notes: `docs/ARCHITECTURE.md` → "Web UI".

## Run locally (mock mode, no AWS)

```
npm install
npm run dev
```

Open http://localhost:3000, pick a demo user, and try the demo prompts. Mock mode is the default
and shows a MOCK MODE badge: its answers are scripted, not the agent's.

## Run against the deployed stacks

Copy `.env.example` to `.env.local`, set `NEXT_PUBLIC_RXGRID_MODE=live`, and fill in the sanitizer
URL, user pool id and `rxgrid-web` client id from the CDK outputs. Then add the app's origin to
the sanitizer's CORS list (`-c allowedOrigins=...`; `http://localhost:3000` is the default).

## Checks

```
npm test          # vitest: NDJSON parsing, chat reducer, client body allowlist, mock flows, safe Markdown
npm run build
```
