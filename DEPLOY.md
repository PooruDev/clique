# CLIQUE: Vercel + Supabase deployment

Status: **nothing here has been run against a real Supabase project or a real Vercel deployment.** See "Verification status" at the bottom.

## 1. Supabase
1. Create a project. Run `supabase/schema.sql` in the SQL editor.
2. Authentication > Providers: enable **Email** (keep "Confirm email" ON; keep email OTP/magic link enabled), **Google**, **Apple**.
3. Authentication > URL Configuration: **Site URL** = `https://clique-mocha.vercel.app/`. **Redirect URLs** must include
   `https://clique-mocha.vercel.app/`, `https://clique-mocha.vercel.app/get-started.html`, `https://clique-mocha.vercel.app/get-started.html?reset=1` and the same for your `*.vercel.app` preview pattern (e.g. `https://*-yourteam.vercel.app/**`). Google OAuth returns to the production root; `index.html` forwards the callback to `get-started.html` for PKCE code exchange.
4. Set up Resend SMTP and the two code email templates: see section 7.
5. Create cards (SQL editor or service role only): see the last lines of `schema.sql`. Use long random IDs; program each NFC tag with `https://YOURDOMAIN/activate/<ID>`.

## 2. Google OAuth
Google Cloud Console > APIs & Services > Credentials > OAuth client ID (Web). Authorized redirect URI: `https://<project-ref>.supabase.co/auth/v1/callback`.
Put the client ID and secret into Supabase > Providers > Google. Configure the consent screen (app name, domain, support email) and publish it, otherwise only test users can sign in.

## 3. Apple Sign in
Apple Developer account (paid) required. Create an App ID with Sign in with Apple, a **Services ID** (this is the client ID), a **Sign in with Apple key** (.p8), and register your domain and the Return URL `https://<project-ref>.supabase.co/auth/v1/callback`.
Supabase needs the Services ID and a **client secret JWT generated from the .p8 key; it expires every 6 months** and must be regenerated. Apple may return no email (private relay) and only sends the name on first sign-in.

## 4. Vercel
Project settings > Environment Variables (Production and Preview):

| Name | Value | Exposure |
|---|---|---|
| `SUPABASE_URL` | `https://<project-ref>.supabase.co` | public (served to the browser by `/clique-config.js`) |
| `SUPABASE_PUBLISHABLE_KEY` | `sb_publishable_...` (legacy `anon` key also accepted via `SUPABASE_ANON_KEY`) | public by design; security comes from RLS |
| `PUBLIC_PROFILE_URL` | optional, e.g. `https://clique.com/@{username}` | public |

**No service-role key is needed or used by the site.** Keep it out of Vercel unless you add a server-only admin tool (then store it as a non-public variable and never reference it from `index.html`, `get-started.html` or `clique-*.js`).
`vercel.json` provides: `/activate/:cardId` -> `api/activate.js` (server-side validation), `/@username` -> public profile, `/clique-config.js` -> `api/config.js`. There must be **no** `clique-config.js` file in the deployment: a static file shadows the rewrite. Delete it from the repository (`.vercelignore` also excludes it). For local dev use `vercel dev`. Set the environment variables **before** deploying without the file.

## 5. Behaviour to know about
- Published profile = visible to anyone at `/@username`. Activation publishes it; there is no publish toggle in the UI yet (`set_published(false)` exists in SQL).
- Public visitors get only: profile, settings, status note, social/game accounts and wallet methods marked public, education, Space tiles/theme. Balance is withheld unless `balPublic`. Notes, saved theme list, visitor history are private.
- Profile views/likes (`clique.engage.v1`) and Profile View History are still per-browser; they are not synced.
- Remote wins when a device loads; edits made offline and never pushed are overwritten. Images are stored inline (base64) in jsonb, capped at ~4 MB per key.
- Password reset / email-confirmation links must be opened in the **same browser** that requested them (PKCE).
- Tapping your own activated card shows your public profile; sign in at `/get-started.html` for the editor.
- Rate limiting and bot protection (Supabase CAPTCHA, Auth rate limits) are not configured.

## 6. Verification status (nothing is marked working until it is run)
| Item | Status |
|---|---|
| Inline JS syntax of both pages, `clique-cloud.js`, `api/*.js`, `vercel.json` JSON | syntax-checked in a sandbox; `api/activate.js` and `api/config.js` run against stubbed requests (format validation and redirects behave as intended; no service-role key in output) |
| `schema.sql` against Postgres | NOT RUN (no Postgres in the sandbox; never executed anywhere) |
| Registration, login, email code, password login/sign-up, password reset | NOT TESTED (needs Supabase + SMTP) |
| Google / Apple OAuth and redirects | NOT TESTED (needs provider credentials, HTTPS domain) |
| NFC activation, duplicate claim, concurrent claim | NOT TESTED against Supabase |
| `/activate/:id`, `/@username` Vercel routing | NOT TESTED (needs a Vercel deploy) |
| Public profile from another device, private data not leaking | NOT TESTED |
| Direct NFC tap on iOS Safari / Android Chrome, first open | NOT TESTED (needs a physical tag) |

## 7. Email codes through Resend (do in this order)
**Resend**
1. Revoke any API key that has been shared in chat or committed. Create a new one with *Sending access* only.
2. Domains > Add Domain (a subdomain such as `auth.yourdomain` is recommended). Add the DNS records Resend shows (DKIM TXT, SPF TXT, MX; DMARC optional) and wait for **Verified**.

**Supabase**
1. Authentication > Emails > SMTP Settings: enable custom SMTP. Host `smtp.resend.com`, port `465`, username `resend`, password = the new API key (enter it only here), sender name `CLIQUE`, sender email = an address on the verified domain.
2. Authentication > Sign In / Providers > Email: enabled, **Confirm email ON**, OTP length **6**, expiry **3600**.
3. Authentication > Emails > Templates: paste `supabase/templates/confirm-signup.html` into *Confirm sign up* and `magic-link.html` into *Magic link or OTP*. Neither may contain `{{ .ConfirmationURL }}`.
4. Authentication > URL Configuration: Site URL = production origin; Redirect URL `https://YOURDOMAIN/get-started.html`.
5. Authentication > Rate Limits: check the email sending limit against your Resend plan.

Same verified email = same account. Apple "Hide My Email" uses a different address, so it creates a separate account.

## 8. Customer journey (as implemented)
- **Tap 1** (`/activate/<ID>` -> `api/activate.js`): invalid/disabled -> error page; claimed + published -> owner's public profile; otherwise `/get-started.html?card=<ID>`. The ID is saved to `localStorage` and removed from the address bar.
- **Register**: Google or email code. Google returns to `/`, which forwards `code=` to `get-started.html`; the ID is read from `localStorage`, so it survives both paths.
- **Ready**: "Your account is ready. Tap your CLIQUE card again to activate it."
- **Tap 2**: opens `/activate/<ID>` again; `get-started.html` sees a signed-in user, an unclaimed card and a fresh tap, and calls `activate_card` itself. There is no Activate button. Reloads and auth returns never trigger it.
- **Claimed**: success screen, then `index.html` (editor). Every later tap goes straight to `/@username`.
- Re-run `schema.sql` (it is re-runnable) to install the stricter `public_profile`: hidden education, private payment methods, unshared account numbers and non-public balances no longer leave the database.
- A signed-in user who taps an unclaimed card for the first time is activated on that tap (they already finished onboarding).
