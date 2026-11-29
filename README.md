# Freeply

Someone comments **LINK** on your Instagram post. A few seconds later they have a DM
with your link in it, and you were asleep.

Self-hosted, open source, and it runs on Cloudflare's free tier — no monthly bill, no
card on file, and no vendor in the loop beyond the Cloudflare account you deploy it to.
A few thousand lines of TypeScript with no runtime dependencies, which matters here: your
Instagram access tokens sit encrypted in your own Cloudflare D1, touched only by code you
can read end to end.

**What it does**

- Keyword in a comment → private-reply DM. Per post, or across the whole account.
- Several keywords per campaign; any one of them fires it, and each person still gets
  exactly one message.
- Whole-word or contains matching, so `link` doesn't fire on `linking`.
- An account-wide campaign answers a repeat commenter again on a different post, or
  once for the whole account — your choice, per campaign.
- Pick the post from a list with thumbnails, rather than hunting for its ID.
- An optional public reply under the comment — posted only after the DM actually sent.
- Tracked links with click counts that exclude Meta's link-preview crawlers, so the
  number means something. On Android, links hand off to the real browser instead of
  opening in Instagram's webview.
- Per-post results: DMs sent measured against the reach of the post that produced them.
- **Story replies**, off by default per campaign. A reply to your story arrives as an
  ordinary inbound DM, so the 24-hour window is already open — no private reply spent,
  no one-shot limit, no 7-day deadline. Account-wide campaigns only.
- **Ice Breakers**: the tappable questions Instagram shows someone opening a DM with
  you for the first time. One per campaign, published to Meta from the dashboard; a tap
  routes straight to that campaign.
- A dashboard at `/` for campaigns, links, the send log, and connecting accounts.

**How this fork runs.** The Meta app uses **API setup with Unified login**: a business
portfolio, a system user, and tokens that never expire, called on `graph.facebook.com`.
It is served only on its own domain, `dm.thehighzonelab.com`, and only the accounts and
link domains listed in `wrangler.jsonc` are accepted (see
[Locking it down](#locking-it-down)).

**What it costs**

Nothing, on Cloudflare's published free tier. Checked 24 July 2026: Workers Free is
100,000 requests/day; D1 Free is 5 GB with 5 million rows read and 100,000 rows written
per day; Durable Objects are on the free plan when they use the SQLite backend, which is
what this uses. One operator's volume isn't close to any of those. Cloudflare's pricing
is Cloudflare's to change — but there is no bill today and nothing here needs the paid
plan.

**What it isn't**

It runs Instagram accounts *you own*. That's the design, and it's what keeps you out of
Meta App Review, business verification, and content-policy review entirely. There's no
multi-tenant mode, no billing, and no DM inbox.

---

## Before you start

On the Instagram side: **the account must be a professional account**
(Business or Creator — either works). Switch it in the Instagram app under
Settings → Account type and tools → Switch to professional account. It's free.

What you do **not** need, despite what half the internet says:

| | |
|---|---|
| A Meta business portfolio | **Required** for Unified login. Create one, or reuse yours. |
| Business verification | Not required — that's an App Review prerequisite, and you're not submitting. |
| A domain | **Required here.** This fork is served only on the custom-domain route in `wrangler.jsonc` (`dm.thehighzonelab.com`). `workers_dev` and `preview_urls` are off, so there is no `*.workers.dev` address. |
| App Review | Not required while the accounts are yours. Add them as testers on your own app and Standard Access covers it. |
| A personal Instagram account | Won't work. This is the one thing you must change. |

### The constraint that shapes everything

Comment-to-DM on Instagram is a **private reply**, not a cold DM. It's a different
mechanism with its own rules, and they decide what you can build:

- **Exactly one message per commenter.** There is no follow-up unless they write back,
  and then only within 24 hours. Your first message has to carry everything.
- **7 days** from the comment to send it. After that the comment is unreachable.
- It runs on the *comments* permission, not the messaging one — although Meta refuses
  the token without the messaging scope anyway. That contradiction is real; see
  [Things Meta doesn't tell you](#things-meta-doesnt-tell-you).

Anyone selling you an Instagram drip sequence is selling you something Instagram
doesn't have.

---

## Setup

The Cloudflare half is a few commands. The Meta half is a dashboard slog, so there's a
browser-agent prompt below that does most of it.

### The short way: hand it to Claude

This repo ships a [`CLAUDE.md`](./CLAUDE.md) written for exactly this. Clone it, open
[Claude Code](https://claude.com/claude-code) in the folder, and say:

```
Set up Freeply for me.
```

Claude reads the runbook and drives the whole thing — checks your Cloudflare login,
creates the database, generates the secrets you shouldn't have to invent, deploys, and
hands you the two browser prompts for the Meta dashboard at the moment you need them.
You do three things it can't: paste two credentials off Meta's screen, flip the app to
Live, and comment on your own post to prove it works.

It won't read your secrets, won't deploy without asking, and won't tell you it's working
until a DM has actually landed.

The rest of this section is the same setup done by hand. Follow it if you'd rather see
every step, or if something in the short way went sideways.

### 1. Cloudflare

Freeply is served only on the custom-domain route in `wrangler.jsonc`
(`dm.thehighzonelab.com`, with `workers_dev: false` and `preview_urls: false`). That
host is the Meta webhook callback, the tracked-link host, and the dashboard URL. The zone
must be on your Cloudflare account. Your D1 database is created for you on first setup,
and its id is written into `wrangler.jsonc` locally — that edit is yours and shouldn't be
committed.

```bash
node -v                 # 22 or newer; wrangler requires it
npm ci --ignore-scripts
npx wrangler login      # skip if wrangler whoami already prints an account
```

**More than one Cloudflare account?** `wrangler whoami` will list them. Put the one you
want in `.dev.vars` as `CLOUDFLARE_ACCOUNT_ID` — it's on the right-hand side of the
dashboard overview — or wrangler won't know which to deploy to.

`npm run setup` in step 3 prints the hostname it read from the route's `pattern` — you'll
paste it into Meta in step 4. To run your own instance, change that pattern, and the
allow-lists below, to yours.

#### Locking it down

Three plain variables in `wrangler.jsonc`. Changing them needs a redeploy, so a stolen
dashboard password can't change them:

| Variable | Effect |
|---|---|
| `ALLOWED_IG_USERNAMES` | Only these Instagram accounts can be connected. Empty means none. |
| `ALLOWED_LINK_DOMAINS` | DM links may point only at these domains (each also allows its `www.` host), https only. Checked when a campaign is saved and again before every send. Empty means no links. |
| `SITE_PRIVACY_URL` | Your main privacy policy, linked from `/privacy` and `/data-deletion`. Empty means no link. |

### 2. Meta app — with Claude in Chrome

Paste this into [Claude in Chrome](https://claude.ai/chrome). It'll drive the Meta
dashboard for you. Do this part *before* deploying.

```
Help me set up a Meta developer app for Freeply, a self-hosted Instagram
comment-to-DM tool. Navigate developers.facebook.com and do the following. If any
screen doesn't match what I've described, stop and show me what you see instead of
guessing — Meta changes this dashboard often.

1. Go to https://developers.facebook.com/apps and start creating a new app.

2. The first screen is "App details". It asks for an App name (30 char limit) and
   pre-fills an App contact email. Ask me for the name before typing it, and show me
   the pre-filled email so I can confirm or change it. Note that Meta rejects app
   names containing "Instagram", "Insta", "Gram", "Face", "Book", or "Meta".

3. The next screen is "Use cases". Choose "Manage messaging & content on Instagram".
   Match on the meaning, not the exact characters. Do NOT pick "Create & manage ads
   with Marketing API" or "Authenticate and request data from users with Facebook
   Login". We won't use the publishing half of this use case.

4. If asked "Which business portfolio do you want to connect to this app?", connect my
   business portfolio. Ask me which one. Unified login needs it.

5. Open the Instagram product from the sidebar → "API setup with Unified login" →
   create a configuration. Permissions: ONLY instagram_basic,
   instagram_manage_comments and instagram_manage_messages (add
   instagram_manage_insights only if I want post stats). Remove ads_management,
   ads_read and instagram_content_publish if they are pre-selected. No ad account.
   Leave the redirect URL empty. Ask me before saving.

6. App roles → add my Instagram account(s) as **Instagram Testers**. Ask me for the
   usernames. I then accept each invite inside the Instagram app (Settings → Apps
   and websites → Tester invites).

7. Do NOT generate the access tokens yet ("Generate access tokens" step). I do that
   myself after the deploy and paste each token straight into the Freeply dashboard.

8. Go to App settings → Basic and tell me the Meta App ID. Do not click "Show" on the
   App Secret and do not read it back to me — just confirm you're on the page.

Then stop and report the Meta App ID. I'll handle the secret and the token myself and
deploy, then come back with a second set of instructions for the webhook.
```

Your Instagram account has to be reachable from the business portfolio; the account
must also be on `ALLOWED_IG_USERNAMES` in `wrangler.jsonc` before it can be connected.

Copy the secret yourself, so it never passes through a model's context:

| `.dev.vars` key | Where it comes from | |
|---|---|---|
| `META_APP_SECRET` | App settings → Basic | **required** — Meta signs webhooks with it |
| `META_APP_ID` | App settings → Basic | optional — the Worker doesn't read it |
| `INSTAGRAM_APP_ID` / `INSTAGRAM_APP_SECRET` | Instagram product → API setup with Instagram login | optional — only for the old connect flow, which new Meta apps no longer get |

### 3. Secrets and deploy

```bash
npm run init
```

Creates `.dev.vars` and generates the three values you shouldn't have to invent —
`META_VERIFY_TOKEN`, `ENCRYPTION_KEY`, `DASHBOARD_PASSWORD` — writing them straight into
the file. They're never printed, so nothing lands in your scrollback or an agent's
transcript. Re-running it never overwrites a value that's already set, so it can't
orphan tokens already encrypted under your current key.

Then open `.dev.vars` and fill in the two it can't know: `META_APP_SECRET` from step 2,
and `OPERATOR_EMAIL` — your contact address, shown on the `/privacy` and
`/data-deletion` pages Meta requires. `META_APP_ID` is optional. Run `npm run init` again to see what's outstanding.

`.dev.vars` is gitignored and is the single source of truth. One command creates the
database, applies migrations, deploys, and pushes every secret:

```bash
npm run setup
```

It prints only names and lengths, never values, so it's safe to run in a shared terminal
or with an agent watching. It refuses to touch Cloudflare if anything is still the
example's value — the dashboard holds live Instagram tokens, and a default password is
the same as no password. Safe to re-run; every step checks the current state first.

### 4. Webhook — second Chrome prompt

Now that there's a live URL, paste this one:

```
Back to the Meta app dashboard for Freeply. Now configure the webhook.

1. Open the Instagram product → Webhooks (or Products → Webhooks).

2. Set the callback URL to: https://YOUR-HOSTNAME/webhook
   Set the verify token to the string I'll give you when you ask.

3. Save. Meta will immediately call that URL to verify it. If it fails, tell me the
   exact error — it's almost always a verify-token mismatch.

4. Subscribe to the "comments" field. Also subscribe to "messages" and
   "messaging_postbacks" — those carry story replies and Ice Breaker taps. Comments
   alone is enough if you only want comment-to-DM.

5. Now switch the app from Development to Live using the toggle at the top of the
   dashboard. This is critical: in Development mode, real comments never reach the
   webhook and only the dashboard's Test button does anything. Skipping this makes a
   working integration look completely broken.

6. Confirm the app shows Live and the comments subscription is active.
```

Replace `YOUR-HOSTNAME` with `dm.thehighzonelab.com` (the route in `wrangler.jsonc`) first.

### 5. Connect an account

Sign in to the dashboard, open **Settings**, paste the system-user token from step 2 into
**Add account**, and submit. Freeply looks up which Instagram accounts the token can
reach, refuses any not on `ALLOWED_IG_USERNAMES`, subscribes the rest to comment
webhooks, and stores the token encrypted in D1. Pasting a fresh token for a connected
account replaces it and keeps its campaigns.

Token types are told apart by prefix. `EAA…` system-user tokens go to
`graph.facebook.com` and never expire, so nothing refreshes them. Old-style `IG…` tokens
still go to `graph.instagram.com` and are still refreshed by the daily cron.

The original Instagram-login OAuth flow is still in the code, behind the small "Connect
with Instagram login instead" link under the form. It isn't the default and needs
`INSTAGRAM_APP_ID` / `INSTAGRAM_APP_SECRET` and a redirect URI
(`https://YOUR-HOSTNAME/auth/callback`) registered in the Meta app, which new Meta apps
no longer offer.

### 6. Confirm it's alive

```bash
npm run tail
```

Create a campaign first — a keyword, a message, and either a specific post or
account-wide — then comment that keyword on the post **from a different Instagram
account**. Freeply ignores comments made by the connected account itself, so testing
from the account you just connected produces `skip: comment is from the connected
account` and nothing else, which reads exactly like a broken setup.

You should see the parsed comment in the log stream, the campaign it matched, and the
send. Then check the DM actually arrived — "sent" in the log and a message in an inbox
are two different claims, and only the second one counts.

---

## Things Meta doesn't tell you

Every line here cost at least an hour to find.

**Which app secret signs webhooks depends on the login flow.** Under Unified login, Meta
signs with the app secret from App settings → Basic (`META_APP_SECRET`). The original
Instagram-login flow auto-provisions a *nested* Instagram identity with its own app ID
and secret, and signs with that one (`INSTAGRAM_APP_SECRET`). Meta's docs only ever say
"your app's App Secret." The Worker accepts a signature from either secret that is set,
never an empty one. The Instagram app ID is also the OAuth `client_id` for the old
Business Login flow; the Meta one is not.

**The signature covers the raw request bytes.** Parse the body to JSON, re-serialize it,
and the digest changes — every webhook fails with nothing in the logs to explain it.

**Webhooks only fire when the app is in Live mode.** In Development mode, only the
dashboard's Test button delivers anything. This is indistinguishable from a broken
integration.

**Authorizing an account does not subscribe it to webhooks.** That's a separate POST to
`/me/subscribed_apps`. The dashboard's token generator does it silently, so a hand-built
OAuth flow looks connected and receives nothing forever. Check with
`GET /{ig-user-id}/subscribed_apps` — *not* `/{app-id}/subscriptions`, which returns an
empty array even when everything is correct.

**An account has two IDs.** `/me` returns an app-scoped `id` and an Instagram Business
`user_id` (the `17841…` form). Webhooks and the messages endpoint both use `user_id`.
Match on the other one and nothing routes, quietly.

**Private replies need the messaging scope, despite the documentation.** Meta's
private-reply docs list only `instagram_business_basic` and
`instagram_business_manage_comments`. A token with exactly those two is refused with
`IGApiException 10: Application does not have permission for this action`.

**Adding a scope later does nothing without `force_reauth`.** Instagram short-circuits
an account that already authorized and hands back a code carrying the *old* grant. The
reconnect appears to succeed and changes nothing.

**Meta redelivers webhooks.** We watched two extra deliveries of the same comment arrive
within four seconds. Since a private reply is one-shot per commenter, a duplicate spends
something you can't get back. Freeply claims each commenter in a Durable Object before
sending and releases the claim if the send fails, so redeliveries are dropped and genuine
retries still work.

---

## Troubleshooting

Setup, before anything is running:

| Symptom | Cause |
|---|---|
| `npm run setup` fails at the deploy | The `routes` hostname in `wrangler.jsonc` must be on a zone in the Cloudflare account you're deploying to. There is no workers.dev fallback: `workers_dev` is off |
| Deploy fails with "more than one account" | Your login sees several Cloudflare accounts. Set `CLOUDFLARE_ACCOUNT_ID` in `.dev.vars` and re-run |
| `npm run setup` says a value is "still the example value" | It's unedited in `.dev.vars`. `npm run init` fills the three generated ones; `META_APP_SECRET` and `OPERATOR_EMAIL` are yours |
| Settings → Add account says "Could not connect" | The token is wrong, expired, or the account isn't in the app's Unified login configuration |
| Settings → Add account says the account "is not on the allowed list" | Add the username to `ALLOWED_IG_USERNAMES` in `wrangler.jsonc` and redeploy |
| A campaign won't save, or a DM isn't sent, because of a link | The URL's domain isn't in `ALLOWED_LINK_DOMAINS` (https only, apex and `www.` only) |
| Old Instagram-login flow: "Invalid redirect_uri" | `https://YOUR-HOSTNAME/auth/callback` isn't registered under Instagram → API setup with Instagram login → Business login settings |
| `npm run dev` exits immediately | Node older than 22, or a non-function export added to `src/index.ts` — workerd refuses to mount one |

Running:

| Symptom | Cause |
|---|---|
| Webhook never fires on real comments | App still in Development mode — it must be published/Live |
| Verification fails when saving callback URL | `META_VERIFY_TOKEN` doesn't match the dashboard |
| Every webhook returns 403 | Signature computed over re-serialized JSON, not raw bytes |
| Webhooks 403 despite a correct secret | Check `META_APP_SECRET` in `.dev.vars` is the one from App settings → Basic. Apps on the old Instagram-login flow sign with `INSTAGRAM_APP_SECRET` instead |
| OAuth flow rejects scopes | Wrong use case chosen at app creation |
| Old flow: OAuth `client_id` rejected | You used the Meta app ID; Business Login wants the **Instagram** app ID |
| Can't generate an access token | The account isn't an Instagram Tester on the app yet, or its invite wasn't accepted in the Instagram app |
| Can't add Instagram account | Account is personal, not Business or Creator |
| Account authorized but no webhooks arrive | OAuth doesn't subscribe. Check `GET /{ig-user-id}/subscribed_apps`; `/auth/callback` now does this automatically |
| `IGApiException 10: Application does not have permission` | Token lacks `instagram_manage_messages` (Unified login; `instagram_business_manage_messages` on the old Instagram login). Required for private replies despite the docs |
| Nothing routes to the right account | Match on `user_id` (`17841…`), not the app-scoped `id`. Both come back from `/me` |
| Campaign never fires and nothing is wrong with it | Another active campaign shadows it — same account, keyword, and scope. The dashboard flags this |
| 1101 right after a deploy adding a DO method | The warm Durable Object is still on old code. Retry once it cycles |

---

## How it's built

One Cloudflare Worker. D1 for campaigns, links, the send log, and cached post metrics.
One Durable Object per connected Instagram account. Two cron triggers. No framework, no
build step beyond `wrangler`, no runtime dependencies.

```
Meta → POST /webhook
  ├─ verify X-Hub-Signature-256 against the raw bytes
  ├─ return 200 immediately — Meta retries anything slow
  └─ per comment, in the background:
       ├─ find the first active campaign matching the post and any of its keywords
       ├─ claim the commenter in that account's Durable Object → already
       │    claimed means this is a redelivery; log it and stop
       └─ hand the finished message to the Durable Object, which sends it,
            posts the public reply if the DM landed, and writes the log

cron, every 15 min  → poll for comments whose webhook never arrived, and
                      replay them through the same path
cron, daily         → renew any access token inside a week of expiring
```

The Durable Object exists for one reason: dedupe has to be correct under a burst. D1 is
eventually consistent across regions and would let a duplicate through when the same
person comments twice in three seconds. A Durable Object is single-threaded per account,
which is the serialization this needs. It's also why sends are per-account rather than
global.

It owns the retries too. A failed send goes into an outbox inside the same object and
comes back on a backoff — 30s, 2m, 10m, 30m, an hour — because a claim, its release, and
the retry between them are one piece of state, and splitting them across a queue and a
Durable Object makes two systems that can disagree. What's worth retrying is decided by
Meta's *error code*, not the HTTP status: Meta returns most rate limits as HTTP 400, so
reading the status alone treats a throttle as a permanent mistake and throws the lead
away.

`/l/:code` handles tracked links. A click only counts when the request looks like a real
navigation — Instagram fetches every URL in a DM to build a preview, and counting those
turns click totals into noise. Instagram's in-app *browser* sends a user-agent containing
"instagram" too, so the filter can't just match the name; it checks `Sec-Fetch-Mode`.

### What's proven, and what's only written

The comment → DM → public reply loop has been running in production and the dedupe is
proven against real Meta redelivery: two extra deliveries of the same comment arrived
within four seconds and neither produced a second DM.

**The reliability layer around it is deployed but unproven.** Token refresh,
missed-webhook reconciliation, and send retries are implemented, covered by the test
suite, and their cron triggers have been running since 25 July 2026 — but not one of the
failure paths they exist for has actually occurred. Read them as written and tested, not
as proven. In particular:

- **Token refresh has never actually renewed a token.** It only applies to old-style
  `IG…` tokens, which stop working ~60 days after connecting unless a cron renews them.
  `EAA…` system-user tokens never expire and are never refreshed. The dashboard shows
  the countdown either way.
- **Reconciliation has never recovered a real dropped webhook.** The polling, the 7-day
  cutoff and the dedupe on replay are all there and tested; the case they exist for has
  only ever been simulated.
- **No retry has run against a real Graph API failure.** The backoff and the permanent-vs-
  transient split are written against Meta's documented error codes.
- **The post picker calls `GET /me/media`, which hasn't been exercised live either.** If it
  returns nothing the form falls back to the raw post ID field, so this one fails softly.
- **Story replies and Ice Breakers have never run against live Meta at all.** They're the
  newest thing here, they need the `messages` and `messaging_postbacks` webhook fields
  subscribed, and whether Meta delivers a story reply with the story id attached — which
  is what per-story dedupe depends on — has only been assumed, not observed.
- **Whether Meta's one-shot rule is per comment or per commenter is an assumption.** An
  account-wide campaign answering the same person on a second post depends on it being
  per comment. The evidence is a thread observed on someone else's account, not a test on
  ours — see the note on `dedupeKey` in `src/db.ts`. If the stricter reading is right,
  Meta refuses the second send and it lands as `failed` in the log rather than vanishing.

Genuine gaps, still:

- **No DM inbox.** Instagram opens a 24-hour window when someone replies to your DM, the
  default copy asks for a reply, and nothing listens for one.
- **Single-tenant only.** Accounts you have a role on. Anything else means App Review.
- **No pacing.** Nothing spaces sends out to stay under Meta's throughput limits; the
  retry backoff reacts to a throttle after it happens.

---

## Local development

```bash
npm run init    # creates .dev.vars; locally the values only need to match each other
npm run dev     # applies migrations to the local D1 first, then serves on :8787
```

The local database is a separate SQLite file under `.wrangler/`, untouched by anything
remote. `npm run dev` applies migrations to it on every start — without that the Worker
comes up against a database with no tables and 500s on its own dashboard.

Exercise the webhook without involving Meta. Sign with `META_APP_SECRET`, which is what
Meta signs with under Unified login (`INSTAGRAM_APP_SECRET` is also accepted, if set).

```bash
BODY='{"object":"instagram","entry":[{"id":"178414","changes":[{"field":"comments","value":{"id":"18000","text":"LINK please","media":{"id":"17900"},"from":{"id":"78000","username":"someuser"}}}]}]}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$(grep META_APP_SECRET .dev.vars | cut -d'"' -f2)" | sed 's/^.*= //')
curl -s -X POST http://127.0.0.1:8787/webhook \
  -H "content-type: application/json" \
  -H "x-hub-signature-256: sha256=$SIG" -d "$BODY"
```

To retest with a commenter who has already been messaged, clear that account's dedupe
state: dashboard → **Settings** → *Reset dedupe for @account*. It forgets who has been
messaged; it does not resend anything.

```bash
npm test        # 279 tests against workerd, with a real D1 and Durable Object
npm run typecheck
```

## Notes for contributors

The signature is computed over the **raw request bytes**. `receiveEvent` reads
`arrayBuffer()` before any parsing for exactly this reason — parse to JSON, re-serialize,
and the digest changes, so every webhook 403s with no obvious cause.

Dedupe state lives in the Durable Object, not in D1. Clearing the send log does *not*
let already-messaged people be messaged again, which is the correct behaviour and the
opposite of what most people expect.

A send that's mid-retry has no row in `sends` yet — its outcome isn't known. That's why
reconciliation asks the Durable Object what's still pending instead of trusting the log;
without it, a message on its way would be counted as missed and replayed.

**Privacy and hardening.** The send log (D1 `sends`) and the dedupe records are kept for
30 days, then deleted. Worker logs carry ids and outcomes, never message text or
usernames. HTML pages are served with a CSP and the other security headers, and every
response carries `X-Content-Type-Options: nosniff`.

`scripts/token.mjs` prints a decrypted access token, a live credential. It's a debugging
aid: pipe it, never paste it where it will be recorded, and never run it in production.

`npm run setup` writes two local edits into `wrangler.jsonc`: your D1 `database_id` and
your `OPERATOR_EMAIL`. Both are correct for you and wrong for everyone else — keep them
out of commits and pull requests. `git diff wrangler.jsonc` before staging.

[`CLAUDE.md`](./CLAUDE.md) is the runbook Claude follows for setup and for changes here.
If you change the setup flow, the Meta prompts, or one of the four traps in "Things Meta
doesn't tell you", update it in the same pull request — it drifts silently otherwise, and
a stale runbook is worse than none.

---

## License

MIT. See [LICENSE](./LICENSE).

It runs your own Instagram accounts, and what you send through it is yours to answer for.
Meta's Platform Terms still apply to anything built on their API.
