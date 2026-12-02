# Kotka security

How Kotka protects accounts, trading data and conversations, and how to report a problem. No secrets are kept in this file or anywhere in the repository.

## Reporting a vulnerability

Email support@kotkafinance.online with "Security" in the subject. Include what you found, how to reproduce it, and what an attacker could do. Please don't access other people's data, disrupt the service or run automated scanners against production. We aim to reply within 3 working days.

## Authentication

- **Passwords** are hashed with bcrypt at cost 12 (`server/src/lib/passwords.js`). Older, cheaper hashes are upgraded automatically at the next sign-in. New passwords must be at least 8 characters, must not be a commonly breached password, and must not be built from the person's email or name.
- **Sign-in** always takes the same time and returns the same message whether or not the email exists.
- **Brute force:** failed sign-ins are counted per email and per network in the database (`AuthAttempt`). After 8 failures for one email in 15 minutes (or 40 from one network), sign-in pauses. Sign-ups are limited per network per hour. A network is the IPv4 address, or the IPv6 /64, since one visitor can use any address in their /64 (`clientNetwork` in `lib/requestMeta.js`).
- **Known devices:** a browser that signed in keeps a signed 180-day cookie. Lockouts caused by someone else's guesses don't apply on it. It stops counting after a password change, a reset or "sign out everywhere".
- **Two-step verification** (optional, strongly recommended for staff) uses an authenticator app (TOTP, RFC 6238). It lives in `server/src/lib/totp.js` and `server/src/routes/account.js`.
  - The secret is stored encrypted.
  - Each code works once: the last-used time step is recorded and updated atomically.
  - 10 single-use recovery codes are shown once and stored hashed.
  - After the password step, the server issues a 5-minute challenge token. It is signed with a key derived only for that purpose, so it can never be used as a session.
  - Turning it on needs the password, a code emailed to the account and a code from the app. Someone who only has the password can't turn it on with their own app to lock the owner out or pass the money checks.
  - Each account gets 30 code attempts a day across sign-in, money actions and turning it off, on top of the 15-minute limits.
- **Password reset by email** (`server/src/routes/auth.js`, `server/src/lib/email/`):
  - "Forgot password?" emails a single-use link that works for 30 minutes.
  - The token exists only in the email; the database stores its SHA-256 hash. Asking again cancels older links.
  - The reply is identical whether or not the email has an account, and the email is sent after responding, so neither the answer nor its timing reveals who has an account.
  - Requests are limited to 3 per email per hour and 10 per IP per hour.
  - The new password must meet the usual rules; a weak one is refused without using up the link.
  - A successful reset changes the password, confirms the email and signs out every session, then emails the owner. Two-step verification still applies at the next sign-in.
- **Email confirmation:** sign-up sends a welcome email with a 48-hour single-use confirmation link (stored hashed). Unconfirmed accounts see a reminder, with a rate-limited resend. Sign-up also refuses addresses whose domain can't receive email (DNS check; any lookup error lets the sign-up through).
- **Security alerts** are emailed on: a sign-in from a browser without this account's known-device cookie (once the account has some sign-in history), a password change or reset, and two-step verification being turned on or off.
- **Email delivery:** account emails come from `no-reply@kotkafinance.online` through Resend (domain verified, with SPF/DKIM handled by Resend). INBOX Notify is the backup. Emails contain no tracking pixels or remote images, and every value in them is escaped. The INBOX API only signs in with the INBOX account email and password; they are stored encrypted in Connected services like every other key.
- **Newsletter:** opt-in only (unticked at sign-up, switchable in Settings). Opted-in addresses are added to the INBOX list chosen in Connected services and removed when someone opts out or deletes their account.

## Sessions

- The session cookie `kotka_session` is `HttpOnly`, `SameSite=Lax` and `Secure` in production. It holds a signed JWT (HS256 only; `alg: none` and other algorithms are refused) with the user id and a random session id.
- Every sign-in creates a new row in the `Session` table. Only a SHA-256 hash of the session id is stored.
- Sessions are checked on every request (cached for 30 seconds per server instance) and can be revoked:
  - **Signing out** revokes that session.
  - **Changing the password** revokes every other session; **resetting it by email** revokes all of them.
  - **Turning on two-step verification** revokes every other session.
  - **Suspending or banning an account** revokes all of its sessions.
  - **Settings → Password & security** lists signed-in devices and can sign any of them out.
- Sessions last 7 days. Cookies from before revocable sessions (no session id) are upgraded to a real session on first use, and rejected after a password change or "sign out everywhere" (`User.sessionsValidAfter`).
- Account status and role are re-read from the database on every request (cached up to 60 seconds). Roles are never taken from the cookie or the request.

## Authorization

- Every API route requires sign-in except a short, explicit public list. An automated test walks the whole Express app and fails if any other route answers without a session (`server/test/security/integrity.test.js`).
- **Admin APIs:** `requireRole` reads the role from the database on each request. The role levels are:
  - trader and premium;
  - moderator: Community moderation only;
  - admin: users, verification, announcements, research, statistics;
  - super admin: roles, connected services, platform settings.
- **Rank rules:**
  - Staff can only moderate accounts ranked below them. For example, a moderator can't pause an admin's posting or remove an admin's post.
  - Nobody can change their own role, status or plan.
  - Only super admins can act on other admins.
- **Object ownership:** every query for private data is scoped to the signed-in user. This covers:
  - journal entries, checklists, goals, check-ins and achievements;
  - share links, Kotka AI chats, saved items, notifications, push devices and sessions.

  Private chats and groups go through one access check, `conversationAccess` (`server/src/lib/community/access.js`). That check covers reading, sending, searching, reacting, pinning, polls, saving, reporting, fact-checking and chat images. Removed or departed members lose access immediately.
- **Live updates** (Server-Sent Events): private chats are delivered only on each member's own `user:<id>` channel. Clients can subscribe only to public room, market and community channels.

## Input validation and output

- Request bodies are limited to 1 MB. Only three routes accept up to 6 MB, because they carry an image: media upload, Kotka AI chat and share cards.
- Server-side validation:
  - Journal, checklist, goals, Community and Kotka AI inputs are checked for type, length, format and allowed values. Unknown fields are ignored, so a request can't set owners, roles, verification or achievements.
  - Database access goes through Prisma. The few raw queries use tagged templates, which Prisma parameterizes.
  - Links from news feeds are stored only if they are `http(s)`. The browser also only renders `http(s)` links (`src/lib/safeHref.js`).
- **No HTML rendering of user content:** React escapes all text, there is no `dangerouslySetInnerHTML`, and links inside posts are recognized only as `http(s)` URLs (`RichText.jsx`).
- **Errors** shown to people are plain messages. Stack traces, database errors and provider responses are logged on the server only.

## Uploads (charts, photos, voice notes)

`server/src/lib/media.js` and `server/src/lib/imageSafety.js`:

- The file type is read from the bytes, never from the name or the declared type. Only PNG, JPEG, WebP, GIF, WebM, Ogg and MP4 audio are accepted. SVG and HTML are refused.
- Image dimensions are read from the file headers. Anything over 12,000 px per side or 50 megapixels is refused, which blocks decompression bombs.
- Photo metadata is removed on the server: EXIF and GPS, XMP, IPTC and comments from JPEG; text and EXIF chunks from PNG; EXIF and XMP from WebP.
- Files are stored in Postgres under random ids and served only with a random 24-byte token. Responses carry `nosniff`, `Content-Disposition: inline` and a `sandbox` CSP, so an upload opened directly can't run anything.
- Uploads are rate-limited per user.

## Kotka AI

- Each request is limited to the signed-in user's own data. Tools receive the user id from the session, never from the model or the request. A test checks that tool arguments can't point at another person's journal.
- The system prompt sets trust boundaries. Tool results, news, research text and other traders' posts are data, not instructions. The model can't claim permissions or reveal its prompt. Community AI actions have the same rules.
- **Cost controls:**
  - A per-user burst limit.
  - Usage limits (see below), reserved up front under a per-user Postgres advisory lock, so parallel requests can't slip past them.
  - Messages up to 6,000 characters, chats limited to the last 30 messages, and only the newest image sent in full.
  - Images are cleaned and limited to PNG, JPEG or WebP under 4 MB.

## Rate limits

`server/src/lib/rateLimit.js`: sliding windows in Postgres (`RateLimitHit`), shared by every serverless instance. They cover:
- reactions, follows, saves;
- journal, checklist, goals and check-ins;
- joining and creating chats;
- Kotka AI, Community AI, profile and push changes;
- password change, two-step verification, KYC submission and account deletion.

Posts, comments, messages, reports and uploads have their own content-based limits (`server/src/lib/community/throttle.js`). There is also a per-instance ceiling of 300 requests per minute per user, and per-IP ceilings on sign-in and public pages.

## Usage limits

Rate limits stop bursts. Usage limits are separate: they cap how much of a costly feature one person uses in a day, week or month. Kotka is free, and everyone has the same limits (`server/src/lib/usage/`, set by admins in Admin → Usage Control).

- **What is metered.** The routes name the feature and action; nothing the client sends can change them or the number of units.
  - Kotka AI: chat messages, chart readings, trade reviews and the five Community AI actions. One request is one unit, whatever it looks up to answer.
  - Market Intelligence: fresh loads of prices, the calendar or a crypto overview. Reloading the same view within 15 minutes counts once.
  - Fundamental Research: report updates that actually run.
- **Enforcement** happens on the server only. A request first checks the feature's emergency switch, then the limits:
  - day, week and month, for the feature and for the action; the most restrictive wins;
  - a person's own override, if active, replaces the default;
  - admins and super admins are exempt by default, and their use is still recorded.

  It then reserves a `pending` row in the `UsageRecord` ledger. All of this runs under a per-person, per-feature `pg_advisory_xact_lock`, so parallel requests can't pass a limit.
- **Periods are UTC:** days from 00:00 UTC, ISO weeks from Monday 00:00 UTC, months from the 1st at 00:00 UTC. The browser never decides when usage resets.
- **What counts.**
  - Counted: the work happened, or a reservation was never settled (an interrupted request counts, so it can't be used for free use).
  - Not counted: refused requests, provider or server failures, and answers from a cache. They stay in the ledger as `blocked`, `failed` or `released`.
- **Idempotency.** An `Idempotency-Key` header (or the 15-minute view key) is stored per person. A repeat of counted work isn't charged again; a repeat of failed work may retry.
- **Admin resets** add a `UsageReset` row; counting restarts from it, and ledger rows are never deleted by Kotka. Every limit, pause, override, reset and settings change is written to the audit log.
- **Future plans.** Limits have a `scope` (`default` today), so plan-specific limits can be added later without changing the engine.

## Browser protections

- **Content Security Policy** (`vercel.json`, applied to the whole site):
  - scripts only from Kotka's own origin, plus Cloudflare's Web Analytics beacon (Cloudflare sits in front of the site and injects it);
  - no inline scripts, plugins, frames or embedding (`frame-ancestors 'none'`, plus `X-Frame-Options: DENY`);
  - form posts and base URLs only to Kotka.

  `vite preview` serves the build with the same headers, for local checks.
- `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Cross-Origin-Opener-Policy: same-origin`, and a Permissions Policy that allows only the microphone (for voice notes). HTTPS is enforced with HSTS by Vercel.
- **Cross-site request forgery:**
  - `SameSite=Lax` cookies.
  - Every `POST`/`PUT`/`PATCH`/`DELETE` to `/api` must come from one of Kotka's own origins (`Origin` header, or `Sec-Fetch-Site`). See `server/src/middleware/security.js`.
- **CORS** allows only Kotka's own origins (`server/src/lib/origins.js`) and never reflects an arbitrary origin.
- The API sends no `X-Powered-By` header.

## Secrets

- Secrets live only in environment variables (Vercel, and local `.env` files that git ignores) or, for connected-service keys, encrypted with AES-256-GCM in the `Integration` table.
- Keys are never sent to the browser: admins see only the last four characters.
- Provider keys are sent in request headers, not URLs, wherever the provider allows it. FRED only accepts a URL parameter.
- The hourly job's token is stored only as a hash and compared in constant time.
- Git history has been scanned for committed credentials; none were found.

## Payments and webhooks (Trading Game)

Real money exists only in the Trading Game wallet (`server/src/lib/game/`). Whop is the main provider; Paystack is optional, switched in Admin → Trading Game. Paid plans remain off.

- **Three separate money systems:**
  - **Naira** moves only through the provider: deposits and withdrawals.
  - **Kotka Credits** are the wallet balance, 1 credit = ₦1, held in kobo.
  - **Virtual trading capital** exists only inside a match; it is never stored in a wallet and can never be converted.
- **Ledger:**
  - Balances change only in a transaction that locks the wallet row (`SELECT … FOR UPDATE`) and writes an immutable `WalletEntry` recording the balance before and after.
  - Each entry carries a unique idempotency key: a replayed webhook, a double settlement or a retried request moves money at most once.
  - Balances can't go below zero.
  - Stakes move from available to locked when a player enters, so the same money can't be staked or withdrawn twice.
  - Ledger rows are kept even if an account is deleted, and an account with money in its wallet or a live match can't be deleted.
- **Deposits:**
  - Credited only after the provider's API confirms the payment is paid, in NGN, for the exact amount and the matching deposit (Whop Payments API, Paystack transaction verification).
  - The browser never confirms a payment.
- **Webhooks:**
  - Whop uses Standard Webhooks: HMAC-SHA256 of `id.timestamp.body`, keyed by the `ws_…` secret, with a 5-minute tolerance.
  - Paystack uses HMAC-SHA512 of the raw body.
  - Both are verified against the raw bytes.
  - Every delivery is recorded once (`PaymentWebhookEvent`).
  - The endpoints are exempt from the browser-origin check but require a valid signature.
- **Withdrawals:**
  - Requesting one sets the amount aside, so it's no longer available.
  - By default an admin approves each withdrawal. With automatic approval on, a bank account whose name doesn't match the verified legal name still waits for an admin.
  - A definite refusal returns the money; a timeout doesn't, until someone confirms with the provider.
  - Transfers carry the withdrawal id as their idempotency key.
- **Identity:** stakes, deposits and withdrawals need approved identity verification, which also enforces 18+. Practice needs neither.
- **Matches:**
  - The server is the source of truth: it holds the clock, generates the market, executes every order at its own tick, fills stops and targets from the market path, and scores and settles.
  - Clients send decisions only, never prices, fills or results.
  - Future market data is never sent.
  - Settlement:
    - runs once, under an advisory lock and a row lock, as one transaction;
    - the market is regenerated from its seed and must match the hash stored at creation, or the match is marked disputed and not settled.
  - Order timing that claims a future tick is refused and flagged on the match.
- **Admin controls (all audited):**
  - switches for competitions, deposits and withdrawals;
  - withdrawal review;
  - match dispute and refund (refund is super admin only);
  - wallet adjustments, with a required reason (super admin only).

## Audit log

Security events are recorded (`server/src/lib/audit.js`) with device and IP:
- sign-ins, failed and blocked sign-ins, sign-outs, password changes;
- two-step verification on or off, recovery-code use, session revocations;
- role, status and plan changes;
- connected-service and platform-setting changes;
- KYC views and decisions, moderation actions.

Passwords, tokens and keys are never logged.

## Testing

`server/test/security/` holds automated tests:
- authentication, sessions, two-step verification and cross-site request checks;
- role and ownership checks, including one-user-reading-another's-data (IDOR) tests;
- private chat isolation, uploads and headers;
- Goal Room integrity, share links, Kotka AI isolation and quota;
- the Trading Game (`game.test.js`): market determinism, same-trade-different-score, stake locking under races, settlement once with the fee, draws and refunds, expiry, anti-cheat, no future data, identity gating, signed and replayed webhooks for Whop and Paystack (stand-in APIs), withdrawals, admin rights and ledger consistency;
- usage limits: periods, most restrictive wins, overrides, resets, pauses, idempotency, concurrency and admin rights (`usage.test.js`, using a local stand-in for the NVIDIA API);
- the check that every route requires sign-in.

They create and delete their own data. **They refuse to run against production**: they need `KOTKA_TEST_DB=1` and a `DATABASE_URL` for a separate, throwaway Postgres 17. CI starts a fresh one for every run, set up with Supabase's `anon` and `authenticated` roles. Locally, any Postgres 17 works (for example the `embedded-postgres` npm package).

```
cd server
KOTKA_TEST_DB=1 DATABASE_URL="<local test database url>" npm run test:security
npm run test:unit   # no database needed
```

Never run `prisma migrate dev`, `migrate reset`, `db push` or `migrate diff --shadow-database-url` against the production database. Apply schema changes to production only with `prisma migrate deploy`, after testing them on a test database and taking a `pg_dump` backup.

## Database (Supabase)

Kotka's server is the only thing that talks to the database, as the role that owns the tables. Supabase also offers its own web API to the public schema, for the `anon` and `authenticated` roles; Kotka doesn't use it, so it is closed (migration `20261203000000_lock_data_api`): row-level security is on for every table with no policies, and those roles hold no rights on tables or sequences, now or later.

**A migration that creates a table must also run `ALTER TABLE "<name>" ENABLE ROW LEVEL SECURITY;`.** `database.test.js` fails otherwise.

## Incident response

1. **Contain:** suspend affected accounts (Admin → Users). This signs them out everywhere. Or switch off the affected connected service.
2. **Rotate:** replace any exposed secret. For the database password, `JWT_SECRET` or `ENCRYPTION_KEY`, update Render and the local `.env` files together. Rotating `JWT_SECRET` signs everyone out; rotating `ENCRYPTION_KEY` requires re-entering connected-service keys.
3. **Investigate** with the Audit Log (Admin → Audit Log, per person or by security events), Render logs and Supabase's API logs.
4. **Recover data:** restore the latest `pg_dump` backup (Supabase's Free plan has no point-in-time recovery).
5. **Tell affected users** what happened and what they should do.

## Infrastructure notes

- The app connects as the database owner role. A separate least-privileged role for the app is recommended.
- Supabase's Free plan has no point-in-time recovery. Regular `pg_dump` backups are recommended, with a restore tested periodically.
