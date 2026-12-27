# Security

Krikbuzz Live is a public repository with a public deployment. This page lists how it is protected and how to report a problem.

## Reporting a vulnerability

Please use GitHub's **private vulnerability reporting** (the *Security* tab, then *Report a vulnerability*). Don't open a public issue for security problems.

## What is in place

**Secrets**
- No secret is in the repository or its history. Production values live only in Fly.io secrets; local `.env` files are git-ignored and excluded from the Docker image.
- GitHub secret scanning and push protection are on, and Dependabot alerts watch the dependencies.

**Accounts and roles**
- Passwords are hashed with bcrypt (cost 10). Login takes the same time whether or not the email exists.
- Tokens are HS256 JWTs signed with a 64-character secret, with the algorithm pinned, so `alg: none` and other algorithms are refused.
- The role is read from the database on every request, never trusted from the token. Signup always creates a fan.
- Brute force is rate-limited per IP and account (10 a minute) and per IP across accounts (100 a minute).

**Input and output**
- Every request body and query is validated with zod. JSON bodies are capped at 10 KB.
- All SQL is parameterized.
- The web client never injects HTML; React escapes all chat and AI text.
- AI output is checked before it is shown, and chat is moderated.

**Browser protections**
- A strict Content Security Policy: scripts and connections go to this site only, plus the one YouTube embed origin.
- HSTS, `X-Frame-Options`, `nosniff`, `Referrer-Policy: no-referrer`, and same-origin COOP and CORP headers.
- CORS is limited to the app's own origin.

**Server-side requests**
- Web Push endpoints must be real browser push services (Google, Mozilla, Apple, Microsoft). This is checked on subscribe and again before every send, so the server can't be pointed at internal addresses.

**Realtime**
- WebSocket messages are size-capped and flood-limited.
- Lobbies, typing and call signalling are members-only, checked on the server.
- Invite codes carry about 67 bits of randomness.

**Information exposure**
- Errors never include stack traces.
- The public health details never include provider error text with account ids, keys, emails or URLs.

**Overload**
- Overload control sheds AI and write traffic before the live score.
- A bounded queue stops login storms from starving the server (see ARCHITECTURE.md §5).

**Runtime**
- The container runs as the unprivileged `node` user.
- CI's token is read-only and CI uses no secrets.
- The local Postgres and Redis listen on localhost only.

**Dependencies**
- `npm audit` reports 0 known vulnerabilities in both the server and the web app.
