import type { AccountDO } from "./account-do";
import {
  clearCookie,
  constantTimeEqual,
  createSession,
  isValidSession,
  sessionCookie,
} from "./auth";
import { scheduled } from "./cron";
import { MANUAL_MEDIA, type Tab, dashboardPage, loginPage } from "./dashboard";
import * as db from "./db";
import { canEscape, escapePage, isInAppBrowser } from "./escape";
import { findDisallowedUrl } from "./links";
import {
  ICE_BREAKER_PREFIX,
  MAX_ICE_BREAKERS,
  STEP_PREFIX,
  type TapStep,
  authorizeUrl,
  buttonTemplate,
  cardTemplate,
  exchangeCodeForToken,
  getAssignedAccounts,
  getMediaStats,
  getFollowStatus,
  getRecentMedia,
  publishIceBreakers,
  stepPayload,
  subscribeToComments,
} from "./instagram";
import { isAllowedUsername } from "./allowed";
import { dataDeletionPage, privacyPage } from "./pages";

export interface Env {
  DB: D1Database;
  ACCOUNT: DurableObjectNamespace<AccountDO>;

  /** Encrypts access tokens at rest. Rotating it orphans stored tokens. */
  ENCRYPTION_KEY: string;
  /** Gates the dashboard and signs its session cookies. */
  DASHBOARD_PASSWORD: string;

  META_APP_SECRET: string;
  // Only for the original Instagram-login connect flow.
  INSTAGRAM_APP_ID?: string;
  INSTAGRAM_APP_SECRET?: string;
  META_VERIFY_TOKEN: string;

  OPERATOR_EMAIL: string;
  // Operator's main privacy policy, linked from /privacy and /data-deletion. Empty = no link.
  SITE_PRIVACY_URL?: string;
  // Comma-separated Instagram usernames that may be connected. Empty or unset refuses all.
  ALLOWED_IG_USERNAMES?: string;
  // Comma-separated domains a campaign may link to (apex + www, https only). Empty = no links.
  ALLOWED_LINK_DOMAINS?: string;
}

export { AccountDO } from "./account-do";

const worker = {
  /** Routes the request, then makes sure no response goes out without nosniff. */
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const res = await worker.route(request, env, ctx);
    if (res.status === 101 || res.webSocket || res.headers.has("x-content-type-options")) return res;
    // Copy: headers on some responses (redirects, fetched ones) are immutable.
    const copy = new Response(res.body, res);
    copy.headers.set("x-content-type-options", "nosniff");
    return copy;
  },

  async route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // Authenticated by signature, never by session — Meta has no cookie.
    if (path === "/webhook") {
      if (request.method === "GET") return verifySubscription(url, env);
      if (request.method === "POST") return receiveEvent(request, env, ctx);
      return new Response("method not allowed", { status: 405 });
    }

    // The example address counts as unset. `npm run setup` refuses to deploy while
    // OPERATOR_EMAIL is still the placeholder, but a bare `wrangler deploy` doesn't,
    // and a contact page Meta requires is worse carrying a fake address than none.
    const configured = env.OPERATOR_EMAIL === "you@example.com" ? "" : env.OPERATOR_EMAIL;
    const operator = configured || "the operator of this instance";
    // Only an https URL is linked; anything else is treated as unset.
    const sitePrivacyUrl = env.SITE_PRIVACY_URL?.startsWith("https://") ? env.SITE_PRIVACY_URL : "";
    if (path === "/privacy") return privacyPage(operator, url.host, sitePrivacyUrl);
    if (path === "/data-deletion") return dataDeletionPage(operator, url.host, sitePrivacyUrl);

    if (path.startsWith("/l/")) {
      const code = path.slice(3);
      const ua = request.headers.get("user-agent") ?? "";

      // The escape page's beacon calls back here. Executing JS proves a real
      // browser, so this is the only count an in-app visit produces.
      if (url.searchParams.get("counted") === "1") {
        await db.resolveLink(env.DB, code, true);
        return new Response(null, { status: 204 });
      }

      // Sec-Fetch-Mode: navigate means a browser is actually going to the page.
      // Link preview fetchers — including Instagram's, which runs when a DM
      // containing a URL is merely displayed — don't set it.
      const mode = request.headers.get("sec-fetch-mode");
      const navigating = mode === null ? !isCrawler(ua) : mode === "navigate";
      // Only Android in-app gets the handoff page; its clicks are counted by
      // that page's beacon instead, so they aren't double-counted here.
      const handoff = canEscape(ua) && navigating;
      const counted = navigating && !isCrawler(ua) && !handoff;

      console.log(
        `link ${code} ${counted ? "COUNTED" : handoff ? "handoff" : "ignored"} ` +
          `in-app=${isInAppBrowser(ua)} sec-fetch-mode=${mode ?? "-"}`,
      );

      const target = await db.resolveLink(env.DB, code, counted);
      if (!target) return new Response("link not found", { status: 404 });

      return handoff ? escapePage(target, ua) : Response.redirect(target, 302);
    }

    if (path === "/login") {
      if (request.method === "GET") return loginPage();
      const form = await request.formData();
      const supplied = String(form.get("password") ?? "");

      if (!env.DASHBOARD_PASSWORD || !constantTimeEqual(supplied, env.DASHBOARD_PASSWORD)) {
        return loginPage("Incorrect password.");
      }
      return new Response(null, {
        status: 302,
        headers: {
          location: "/",
          "set-cookie": sessionCookie(await createSession(env.DASHBOARD_PASSWORD)),
        },
      });
    }

    if (path === "/logout") {
      return new Response(null, {
        status: 302,
        headers: { location: "/login", "set-cookie": clearCookie },
      });
    }

    /* ---- everything past here needs a session ---- */
    if (!(await isValidSession(request.headers.get("cookie"), env.DASHBOARD_PASSWORD))) {
      return new Response(null, { status: 302, headers: { location: "/login" } });
    }

    if (path === "/auth/start") {
      return Response.redirect(
        authorizeUrl(env.INSTAGRAM_APP_ID ?? "", `${url.origin}/auth/callback`),
        302,
      );
    }
    if (path === "/auth/callback") return handleAuthCallback(url, env);
    if (path === "/") {
      const requested = url.searchParams.get("tab");
      const tab: Tab =
        requested === "campaigns" || requested === "links" || requested === "settings"
          ? requested
          : "overview";
      return renderDashboard(env, url.host, tab, url.searchParams.get("edit"), {
        status: url.searchParams.get("status") ?? undefined,
        error: url.searchParams.get("error") ?? undefined,
      });
    }

    if (request.method === "POST") {
      const form = await request.formData();
      const s = (k: string) => String(form.get(k) ?? "").trim();
      // The picker posts the chosen post's ID; its last option hands over to the
      // manual field instead, which is the only way in for a post too old to be
      // in the cached list.
      const pickedMediaId = () => {
        const picked = s("media_id");
        return (picked === MANUAL_MEDIA ? s("media_id_manual") : picked) || null;
      };

      if (path === "/campaigns") {
        // Creating the link is part of creating the campaign — asking someone to
        // make one separately and wire it up by hand is a step with no purpose.
        let linkId: string | null = null;
        const targetUrl = db.normalizeUrl(s("link_url"));
        const style = readDmStyle(s);
        const refused =
          refuseLinks(env, s("link_url"), targetUrl, [s("dm_message"), s("public_reply"), ...style.texts], style.imageRaw) ??
          refuseDmStyle(env, style, targetUrl);
        if (refused) return refused;
        if (targetUrl) {
          linkId = db.newId();
          await db.saveLink(env.DB, {
            id: linkId,
            code: db.newLinkCode(),
            targetUrl,
            tracked: s("track_link") !== "no",
          });
        }

        await db.saveCampaign(env.DB, {
          id: db.newId(),
          igUserId: s("ig_user_id"),
          name: s("name"),
          mediaId: pickedMediaId(),
          keywords: db.splitKeywords(s("keywords")),
          matchMode: s("match_mode") === "whole_word" ? "whole_word" : "contains",
          dedupeScope: s("dedupe_scope") === "campaign" ? "campaign" : "per_post",
          storyReplies: s("story_replies") === "1",
          iceBreaker: s("ice_breaker") || null,
          dmMessage: s("dm_message"),
          publicReply: s("public_reply") || null,
          linkId,
          active: true,
          ...styleFields(style, targetUrl),
        });
        return redirect("/?tab=campaigns");
      }

      const campaignUpdate = path.match(/^\/campaigns\/([^/]+)\/update$/);
      if (campaignUpdate) {
        const existing = await db.getCampaign(env.DB, campaignUpdate[1]);
        if (!existing) return redirect("/?tab=campaigns");

        // Blank link field keeps the current link; a new URL replaces it; the
        // checkbox detaches it. Replaced links stay in the table with their
        // click history rather than vanishing.
        let linkId = existing.linkId;
        const targetUrl = db.normalizeUrl(s("link_url"));
        const tracked = s("track_link") !== "no";
        const currentLink = existing.linkId ? await db.getLink(env.DB, existing.linkId) : null;

        // Checked before any link row is written, so a refused save changes nothing.
        const style = readDmStyle(s);
        const finalTarget =
          s("remove_link") === "1" ? null : (targetUrl ?? currentLink?.targetUrl ?? null);
        const refused =
          refuseLinks(env, s("link_url"), finalTarget, [s("dm_message"), s("public_reply"), ...style.texts], style.imageRaw) ??
          refuseDmStyle(env, style, finalTarget);
        if (refused) return refused;

        if (s("remove_link") === "1") {
          linkId = null;
        } else if (targetUrl && currentLink && targetUrl === currentLink.targetUrl) {
          // Same destination. The form prefills the current URL, so a save that
          // didn't touch the link arrives looking exactly like a replacement —
          // minting a row for it every time is what left three short codes
          // pointing at one page, each splitting the click count. Only the
          // tracked choice can have moved, and that belongs on the row we have.
          if (tracked !== currentLink.tracked) {
            await db.saveLink(env.DB, { ...currentLink, tracked });
          }
        } else if (targetUrl) {
          linkId = db.newId();
          await db.saveLink(env.DB, {
            id: linkId,
            code: db.newLinkCode(),
            targetUrl,
            tracked,
          });
        }

        await db.saveCampaign(env.DB, {
          ...existing,
          igUserId: s("ig_user_id"),
          name: s("name"),
          mediaId: pickedMediaId(),
          keywords: db.splitKeywords(s("keywords")),
          matchMode: s("match_mode") === "whole_word" ? "whole_word" : "contains",
          dedupeScope: s("dedupe_scope") === "campaign" ? "campaign" : "per_post",
          storyReplies: s("story_replies") === "1",
          iceBreaker: s("ice_breaker") || null,
          dmMessage: s("dm_message"),
          publicReply: s("public_reply") || null,
          linkId,
          ...styleFields(style, finalTarget),
        });
        return redirect("/?tab=campaigns");
      }

      const campaignAction = path.match(/^\/campaigns\/([^/]+)\/(toggle|delete)$/);
      if (campaignAction) {
        const [, id, action] = campaignAction;
        if (action === "delete") {
          await db.deleteCampaign(env.DB, id);
        } else {
          const c = await db.getCampaign(env.DB, id);
          if (c) await db.saveCampaign(env.DB, { ...c, active: !c.active });
        }
        return redirectHome();
      }

      const linkDelete = path.match(/^\/links\/([^/]+)\/delete$/);
      if (linkDelete) {
        const result = await db.deleteLink(env.DB, linkDelete[1]);
        return redirect(
          result.ok
            ? "/?tab=links"
            : `/?tab=links&error=${encodeURIComponent(
                `That link is used by "${result.usedBy}". Delete or edit the campaign first.`,
              )}`,
        );
      }

      if (path === "/dedupe/clear") {
        const igUserId = s("ig_user_id");
        if (igUserId) {
          const cleared = await env.ACCOUNT.get(env.ACCOUNT.idFromName(igUserId)).clear();
          console.log(`cleared ${cleared} dedupe claim(s) for ${igUserId}`);
        }
        return redirect("/?tab=settings");
      }

      if (path === "/sends/clear") {
        const campaignId = s("campaign_id") || undefined;
        const removed = await db.clearSends(env.DB, campaignId);
        console.log(`cleared ${removed} send record(s)${campaignId ? ` for ${campaignId}` : ""}`);
        return redirect("/?tab=settings");
      }

      if (path === "/ice-breakers/publish") {
        const igUserId = s("ig_user_id");
        const token = igUserId
          ? await db.getAccountToken(env.DB, env.ENCRYPTION_KEY, igUserId)
          : null;
        if (!token) {
          return redirect(
            `/?tab=campaigns&error=${encodeURIComponent("No usable token — reconnect the account.")}`,
          );
        }

        // Whatever the account's campaigns say right now becomes the whole set;
        // Meta stores one list and has no partial update.
        const campaigns = (await db.activeCampaignsFor(env.DB, igUserId))
          .filter((c) => c.iceBreaker)
          .slice(0, MAX_ICE_BREAKERS);

        const result = await publishIceBreakers(
          igUserId,
          campaigns.map((c) => ({
            question: c.iceBreaker as string,
            payload: `${ICE_BREAKER_PREFIX}${c.id}`,
          })),
          token,
        );

        // Also assert the webhook fields the taps arrive on. Publishing prompts
        // nobody can answer is the failure this whole feature is prone to.
        const sub = await subscribeToComments(igUserId, token);
        if (!sub.ok) console.error("re-subscribe failed:", sub.error);

        console.log(
          result.ok
            ? `published ${campaigns.length} ice breaker(s) for ${igUserId}`
            : `ice breaker publish failed (${result.status}): ${result.error}`,
        );
        return redirect(
          result.ok
            ? `/?tab=campaigns&status=${encodeURIComponent(`Published ${campaigns.length} ice breaker(s).`)}`
            : `/?tab=campaigns&error=${encodeURIComponent(`Ice breakers failed: ${result.error ?? result.status}`)}`,
        );
      }

      if (path === "/links/prune") {
        const removed = await db.deleteOrphanLinks(env.DB);
        console.log(`pruned ${removed} unused link(s)`);
        return redirect("/?tab=campaigns");
      }

      if (path === "/accounts/add") {
        const token = s("access_token");
        if (!token) {
          return redirect(`/?tab=settings&error=${encodeURIComponent("Paste an access token first.")}`);
        }
        const found = await getAssignedAccounts(token);
        if (!found.ok) {
          return redirect(
            `/?tab=settings&error=${encodeURIComponent(`Could not connect: ${found.error}`)}`,
          );
        }
        const connected: string[] = [];
        const refused: string[] = [];
        for (const { userId, username } of found.accounts) {
          // Checked before anything is subscribed or stored: a token for someone
          // else's account must leave no trace.
          if (!isAllowedUsername(username, env.ALLOWED_IG_USERNAMES)) {
            console.log(`refused ${userId}: not on the allowed list`);
            refused.push(`@${username}`);
            continue;
          }
          const sub = await subscribeToComments(userId, token);
          if (!sub.ok) console.error(`webhook subscription failed for ${userId}:`, sub.error);
          await db.upsertAccount(env.DB, env.ENCRYPTION_KEY, {
            igUserId: userId,
            username,
            accessToken: token,
          });
          connected.push(`@${username}`);
          console.log(`connected ${userId} via pasted token${sub.ok ? "" : " WITHOUT webhooks"}`);
        }
        if (connected.length) await db.rememberHost(env.DB, url.host);
        if (refused.length) {
          const msg =
            (connected.length ? `Connected ${connected.join(", ")}. ` : "") +
            `${refused.join(", ")} ${refused.length === 1 ? "is" : "are"} not on the allowed list (ALLOWED_IG_USERNAMES).`;
          return redirect(`/?tab=settings&error=${encodeURIComponent(msg)}`);
        }
        return redirect("/?tab=settings");
      }

      const accountDelete = path.match(/^\/accounts\/([^/]+)\/delete$/);
      if (accountDelete) {
        await db.deleteAccount(env.DB, accountDelete[1]);
        return redirect("/?tab=settings");
      }

    }

    return new Response("not found", { status: 404 });
  },

  /**
   * Token refresh and missed-webhook reconciliation — see src/cron.ts. Awaited
   * rather than handed to waitUntil, so a throw shows up against the scheduled
   * event in `wrangler tail` instead of as a stray log line.
   */
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await scheduled(controller, env);
  },
};

export default worker;

const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to } });
const redirectHome = () => redirect("/");

async function renderDashboard(
  env: Env,
  host: string,
  tab: Tab,
  editId: string | null,
  filter: { status?: string; error?: string },
): Promise<Response> {
  const [accounts, campaigns, links, sends, stats, posts] = await Promise.all([
    db.listAccounts(env.DB),
    db.listCampaigns(env.DB),
    db.listLinks(env.DB),
    db.recentSends(env.DB, { status: filter.status }),
    db.sendStats(env.DB),
    db.postPerformance(env.DB),
  ]);

  // Only the overview renders post metrics, and only the campaign form offers
  // the post picker, so each tab pays for its own refresh and no other.
  const fresh = tab === "overview" ? await refreshPostStats(env, posts) : posts;
  const media = tab === "campaigns" ? await pickableMedia(env, accounts) : [];
  const editing = editId ? (campaigns.find((c) => c.id === editId) ?? null) : null;
  return dashboardPage({
    accounts, campaigns, links, sends, stats, posts: fresh, media, host, tab, editing, filter,
  });
}

/** Enough posts to cover a month of regular posting without a long scroll. */
const MEDIA_PICKER_LIMIT = 24;

/**
 * Recent posts for the campaign form, from cache, topped up when it has aged out.
 *
 * Same 15-minute TTL as post insights, and the same tolerance: an account whose
 * media can't be read keeps whatever was cached last, so a token that has lost
 * its permissions leaves the picker stale rather than empty. An account already
 * flagged for reconnection isn't asked at all — its token is refused until a
 * human replaces it, and the form can be opened as often as you like.
 */
async function pickableMedia(env: Env, accounts: db.Account[]): Promise<db.MediaItem[]> {
  const lists = await Promise.all(
    accounts.map(async (account) => {
      const stale = db.cacheIsStale(await db.mediaCheckedAt(env.DB, account.igUserId));
      if (stale && !account.needsReconnect) {
        const token = await db.getAccountToken(env.DB, env.ENCRYPTION_KEY, account.igUserId);
        const media = token ? await getRecentMedia(account.igUserId, token, MEDIA_PICKER_LIMIT) : null;
        if (media) await db.saveAccountMedia(env.DB, account.igUserId, media);
      }
      return db.listAccountMedia(env.DB, account.igUserId, MEDIA_PICKER_LIMIT);
    }),
  );
  return lists.flat();
}

/**
 * Tops up any post whose cached insights have gone stale. Fetches in parallel and
 * tolerates failures — a post whose metrics can't be read still shows its send
 * count rather than blanking the whole section.
 */
async function refreshPostStats(
  env: Env,
  posts: db.PostPerformance[],
): Promise<db.PostPerformance[]> {
  const stale = posts.filter((p) => db.cacheIsStale(p.fetchedAt));
  if (stale.length === 0) return posts;

  const tokens = new Map<string, string | null>();
  const updated = await Promise.all(
    stale.map(async (post) => {
      if (!tokens.has(post.igUserId)) {
        tokens.set(
          post.igUserId,
          await db.getAccountToken(env.DB, env.ENCRYPTION_KEY, post.igUserId),
        );
      }
      const token = tokens.get(post.igUserId);
      if (!token) return null;

      const s = await getMediaStats(post.mediaId, token);
      if (!s) return null;

      await db.savePostStats(env.DB, post.mediaId, s);
      return { ...post, ...s, fetchedAt: Date.now() };
    }),
  );

  const byId = new Map(updated.filter(Boolean).map((p) => [p!.mediaId, p!]));
  return posts.map((p) => byId.get(p.mediaId) ?? p);
}

/* -------------------------------------------------------------------- oauth */

async function handleAuthCallback(url: URL, env: Env): Promise<Response> {
  const error = url.searchParams.get("error_description") ?? url.searchParams.get("error");
  if (error) {
    console.error("oauth callback error:", error);
    return new Response(`Authorization failed: ${error}`, { status: 400 });
  }

  const code = url.searchParams.get("code");
  if (!code) return new Response("Missing authorization code.", { status: 400 });

  const result = await exchangeCodeForToken(
    code,
    env.INSTAGRAM_APP_ID ?? "",
    env.INSTAGRAM_APP_SECRET ?? "",
    `${url.origin}/auth/callback`,
  );
  if (!result.ok) {
    console.error("token exchange failed:", result.error);
    return new Response(`Token exchange failed: ${result.error}`, { status: 400 });
  }

  const { username, userId, expiresIn, accessToken } = result.account;

  // Before anything is subscribed or stored, so a refused account leaves no trace.
  if (!isAllowedUsername(username, env.ALLOWED_IG_USERNAMES)) {
    console.log(`refused ${userId}: not on the allowed list`);
    return new Response(
      `${username ? `@${username}` : "This account"} is not on the allowed list (ALLOWED_IG_USERNAMES). Nothing was stored.`,
      { status: 403, headers: { "content-type": "text/plain; charset=utf-8" } },
    );
  }

  // Authorizing does not subscribe the account to webhooks. Without this the
  // connection looks complete and silently receives nothing.
  const sub = await subscribeToComments(userId, accessToken);
  if (!sub.ok) console.error("webhook subscription failed:", sub.error);

  await db.upsertAccount(env.DB, env.ENCRYPTION_KEY, {
    igUserId: userId,
    username: username ?? "",
    accessToken,
    expiresIn,
  });
  // Earliest reliable moment to learn the hostname the cron will have to build
  // tracked links against: an account can't exist without passing through here.
  await db.rememberHost(env.DB, url.host);

  console.log(`connected ${userId}${sub.ok ? "" : " WITHOUT webhooks"}`);
  return redirectHome();
}

/* ------------------------------------------------------------------ webhook */

function verifySubscription(url: URL, env: Env): Response {
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");

  // Constant-time so the token can't be guessed byte by byte; the empty check keeps an
  // unset secret from matching an empty ?hub.verify_token=.
  const tokenOk =
    !!env.META_VERIFY_TOKEN && token !== null && constantTimeEqual(token, env.META_VERIFY_TOKEN);
  if (mode === "subscribe" && tokenOk && challenge) {
    return new Response(challenge, { headers: { "content-type": "text/plain" } });
  }
  return new Response("forbidden", { status: 403 });
}

async function receiveEvent(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  // The signature covers these exact bytes — parsing then re-serializing changes
  // the digest and fails every time.
  const raw = await request.arrayBuffer();
  const signature = request.headers.get("x-hub-signature-256");

  // Unified login signs with the Meta app secret; the original Instagram-login flow
  // signs with the Instagram app secret. Accept either, but never an empty one — an
  // HMAC keyed with "" is forgeable by anyone.
  let valid = false;
  if (signature !== null) {
    const given = stripPrefix(signature);
    for (const secret of [env.META_APP_SECRET, env.INSTAGRAM_APP_SECRET]) {
      if (!secret) continue;
      if (timingSafeEqual(await hmacHex(raw, secret), given)) valid = true;
    }
  }
  if (!valid) {
    // Silent until now, which made a webhook Meta signed with the wrong secret
    // indistinguishable from one that never arrived — both look like nothing.
    console.error(
      `webhook rejected: ${signature === null ? "no x-hub-signature-256 header" : "signature mismatch — check META_APP_SECRET"}`,
    );
    return new Response("invalid signature", { status: 403 });
  }

  let payload: InstagramWebhookPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    console.error("could not parse webhook body");
    return new Response("ok");
  }

  const host = new URL(request.url).host;
  // The cron has no request to learn this from, and a recovered DM has to carry
  // the same tracked-link host a webhook-driven one would.
  ctx.waitUntil(db.rememberHost(env.DB, host));

  const comments = extractComments(payload);
  const storyReplies = extractStoryReplies(payload);
  const postbacks = extractPostbacks(payload);
  const stepTaps = extractStepTaps(payload);
  if (
    comments.length === 0 &&
    storyReplies.length === 0 &&
    postbacks.length === 0 &&
    stepTaps.length === 0
  ) {
    // A delivery we can't read is the one failure that looked exactly like
    // success: 200 back to Meta, nothing logged, nothing sent. Print the shape
    // that arrived — field names and key names, never values, because the body
    // holds commenters' words and usernames and logs outlive the retention
    // window the privacy page promises.
    const fields = (payload.entry ?? [])
      .flatMap((e) => e.changes ?? [])
      .map((c) => c.field ?? "?");
    const messagingKeys = (payload.entry ?? [])
      .flatMap((e) => e.messaging ?? [])
      .map((m) => `[${Object.keys(m ?? {}).join(", ")}]`);
    console.log(
      `webhook carried nothing we act on — object: ${payload.object ?? "?"}, ` +
        `change fields: [${fields.join(", ")}]` +
        (messagingKeys.length ? `, messaging keys: ${messagingKeys.join(" ")}` : ""),
    );
  }

  for (const comment of comments) {
    console.log(
      `comment ${comment.commentId} on media ${comment.mediaId ?? "-"} for ${comment.igUserId}`,
    );
    // Answer Meta immediately; they retry anything slow or non-200.
    ctx.waitUntil(handleComment(comment, env, host));
  }
  for (const reply of storyReplies) {
    console.log(
      `story reply ${reply.messageId} on story ${reply.storyId ?? "-"} ` +
        `from ${reply.senderId} for ${reply.igUserId}`,
    );
    ctx.waitUntil(handleStoryReply(reply, env, host));
  }
  for (const tap of postbacks) {
    console.log(
      `ice breaker tap ${tap.messageId} from ${tap.senderId} for ${tap.igUserId} ` +
        `(campaign ${tap.campaignId})`,
    );
    ctx.waitUntil(handlePostback(tap, env, host));
  }
  for (const tap of stepTaps) {
    console.log(
      `button tap ${tap.messageId} from ${tap.senderId} for ${tap.igUserId} ` +
        `(campaign ${tap.campaignId}, ${tap.step})`,
    );
    ctx.waitUntil(handleStepTap(tap, env, host));
  }
  return new Response("ok");
}

const DM_STYLE_FIELDS = [
  ["buttonLabel", "button_label", "Button label"],
  ["cardTitle", "card_title", "Card title"],
  ["cardSubtitle", "card_subtitle", "Card subtitle"],
  ["cardButtonLabel", "card_button_label", "Card button label"],
  ["followPrompt", "follow_prompt", "Follow prompt"],
  ["followButtonLabel", "follow_button_label", "Follow button label"],
] as const;

type StyleTextKey = (typeof DM_STYLE_FIELDS)[number][0];

interface DmStyleInput {
  dmStyle: db.DmStyle;
  text: Record<StyleTextKey, string | null>;
  /** The texts that are set, for the URL scan. */
  texts: string[];
  imageRaw: string;
}

/** Reads the DM style fields of a campaign form: trimmed, blank -> null. */
function readDmStyle(s: (k: string) => string): DmStyleInput {
  const text = {} as Record<StyleTextKey, string | null>;
  for (const [key, field] of DM_STYLE_FIELDS) text[key] = s(field) || null;
  return {
    dmStyle: db.toDmStyle(s("dm_style")),
    text,
    texts: Object.values(text).filter((t): t is string => !!t),
    imageRaw: s("card_image_url"),
  };
}

const refuseSave = (message: string) =>
  redirect("/?tab=campaigns&error=" + encodeURIComponent(message));

/** Length, link-needed and image checks; run before anything is written. */
function refuseDmStyle(env: Env, style: DmStyleInput, target: string | null): Response | null {
  for (const [key, , label] of DM_STYLE_FIELDS) {
    const t = style.text[key];
    if (t && t.length > db.DM_STYLE_LIMITS[key]) {
      return refuseSave(`Not saved: ${label} is longer than ${db.DM_STYLE_LIMITS[key]} characters.`);
    }
  }
  if (style.imageRaw && !db.normalizeUrl(style.imageRaw)) {
    return refuseSave("Not saved: Card image URL is not a valid link.");
  }
  if (style.dmStyle !== "link") {
    if (!target) return refuseSave("Not saved: Button first needs a link to put in the card.");
    const image = resolveCardImage(style, target);
    if (image && findDisallowedUrl([], image, env.ALLOWED_LINK_DOMAINS)) {
      return refuseSave(`Not saved: ${image} is not on an allowed domain (ALLOWED_LINK_DOMAINS).`);
    }
  }
  return null;
}

/** The chosen image, else og.png beside the link page when its path ends in "/". */
function resolveCardImage(style: DmStyleInput, target: string | null): string | null {
  const given = style.imageRaw ? db.normalizeUrl(style.imageRaw) : null;
  if (given) return given;
  if (style.dmStyle === "link" || !target) return null;
  try {
    const u = new URL(target);
    return u.pathname.endsWith("/") ? new URL("og.png", u).href : null;
  } catch {
    return null;
  }
}

function styleFields(style: DmStyleInput, target: string | null) {
  return {
    dmStyle: style.dmStyle,
    ...style.text,
    cardImageUrl: resolveCardImage(style, target),
  };
}

/**
 * Save-time link check. normalizeUrl would quietly upgrade http:// to https://
 * or turn evil.io into a link, so the raw field is checked too: any explicit
 * non-https scheme is refused rather than rewritten.
 */
function refuseLinks(
  env: Env,
  rawUrl: string,
  target: string | null,
  texts: string[],
  rawImage = "",
): Response | null {
  const notHttps = (u: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(u) && !/^https:\/\//i.test(u);
  const image = rawImage ? db.normalizeUrl(rawImage) : null;
  const bad =
    (notHttps(rawUrl) ? rawUrl : null) ??
    (notHttps(rawImage) ? rawImage : null) ??
    findDisallowedUrl(texts, target, env.ALLOWED_LINK_DOMAINS) ??
    findDisallowedUrl([], image, env.ALLOWED_LINK_DOMAINS);
  if (!bad) return null;
  const list = env.ALLOWED_LINK_DOMAINS?.trim() || "(none)";
  return redirect(
    "/?tab=campaigns&error=" +
      encodeURIComponent(
        `Not saved: ${bad} is not on an allowed domain (ALLOWED_LINK_DOMAINS). DMs may only link to ${list}.`,
      ),
  );
}

/**
 * Where a comment turned up. Reconciliation replays comments whose webhook never
 * arrived, so it runs the same matching, dedupe and send path — it only differs
 * in how loud it is and what it calls a successful send.
 */
export type CommentSource = "webhook" | "reconcile";

/**
 * Matches a comment to a campaign and hands the send to the account's Durable
 * Object. Returns what was recorded, which the reconciliation poll tallies.
 */
export async function handleComment(
  comment: CommentEvent,
  env: Env,
  host: string,
  source: CommentSource = "webhook",
): Promise<string> {
  // A poll walks every recent comment on every recent post, most of which match
  // nothing. Logging each near-miss the way the webhook path does would bury the
  // recoveries, which are the only thing worth reading in that run.
  const trace = (message: string) => {
    if (source === "webhook") console.log(message);
  };

  // Our own public replies arrive back as comment webhooks. Without this the bot
  // answers itself.
  if (comment.commenterId && comment.commenterId === comment.igUserId) {
    trace("skip: comment is from the connected account");
    return "self";
  }

  const campaigns = await db.activeCampaignsFor(env.DB, comment.igUserId);
  if (campaigns.length === 0) {
    trace(`skip: no active campaigns for ${comment.igUserId}`);
    return "no-campaign";
  }

  // Ordered narrowest-first, so a post-specific campaign wins over account-wide.
  const campaign = campaigns.find(
    (c) =>
      (c.mediaId === null || c.mediaId === comment.mediaId) &&
      matchesKeyword(comment.text, c.keywords, c.matchMode),
  );
  if (!campaign) {
    trace("skip: no campaign matched");
    return "no-match";
  }

  console.log(
    `matched campaign "${campaign.name}" on ${campaign.keywords.map((k) => `"${k}"`).join("/")}` +
      (source === "reconcile" ? " (from reconciliation — webhook was missed)" : ""),
  );

  // The Durable Object reads the token itself when it sends, and again on every
  // retry. This check exists only to fail before a claim is spent on an account
  // that can't send at all.
  if (!(await db.getAccountToken(env.DB, env.ENCRYPTION_KEY, comment.igUserId))) {
    console.error(`no usable token for ${comment.igUserId} — reconnect the account`);
    return "no-token";
  }

  const commenterId = comment.commenterId ?? comment.commentId;
  // Re-checked at send time: a row written around the save check (old data, or
  // edited in the database) must still not DM an outside link. Raw templates and
  // target only, so a commenter's dotted username can't block their own DM.
  const link = campaign.linkId ? await db.getLink(env.DB, campaign.linkId) : null;
  const badUrl = findDisallowedUrl(
    [campaign.dmMessage, campaign.publicReply],
    link?.targetUrl,
    env.ALLOWED_LINK_DOMAINS,
  );
  if (badUrl) {
    console.error(`skip: campaign ${campaign.id} links outside ALLOWED_LINK_DOMAINS`);
    await db.recordSend(env.DB, {
      campaignId: campaign.id,
      igUserId: comment.igUserId,
      commentId: comment.commentId,
      commenterId: commenterId,
      commenterUsername: comment.commenterUsername,
      mediaId: comment.mediaId,
      status: "failed",
      error: `link not allowed: ${badUrl}`,
    });
    return "bad-link";
  }

  const account = env.ACCOUNT.get(env.ACCOUNT.idFromName(comment.igUserId));
  // Not the campaign id: an account-wide campaign claims per post, so someone
  // who comments on a second post is answered rather than refused as a duplicate
  // of the first. See db.dedupeKey().
  const claimKey = db.dedupeKey(campaign, comment.mediaId);

  // Claim before sending. Meta redelivers, and a private reply is one-shot per
  // commenter — a duplicate spends a message that can't be reclaimed.
  if (!(await account.claim(claimKey, commenterId))) {
    trace(`skip: already messaged ${commenterId} for "${campaign.name}"`);
    await db.recordSend(env.DB, {
      campaignId: campaign.id,
      igUserId: comment.igUserId,
      commentId: comment.commentId,
      commenterId,
      commenterUsername: comment.commenterUsername,
      mediaId: comment.mediaId,
      status: "duplicate",
    });
    return "duplicate";
  }

  const wrapped = link !== null && link.tracked !== false;

  if (wrapped && !host) {
    // Only reachable from the cron before any request has taught this instance
    // its own hostname. Sending now would promise a link pointing nowhere.
    await account.release(claimKey, commenterId);
    console.error("skip: tracked link needs a hostname, and none has been seen yet");
    return "no-host";
  }

  // Untracked links go out as the destination itself: no click data and no
  // escape from Meta's webview, but the recipient sees a domain they recognise.
  const linkUrl = link ? (wrapped ? `https://${host}/l/${link.code}` : link.targetUrl) : "";

  const substitute = (s: string) =>
    s
      .replace(/\{username\}/g, comment.commenterUsername ?? "there")
      .replace(/\{link\}/g, linkUrl);

  // The DM is where the link belongs, so a campaign whose copy forgot {link}
  // still delivers one rather than promising something it never includes.
  const fillDm = (s: string) =>
    linkUrl && !s.includes("{link}") ? `${substitute(s)}\n\n${linkUrl}` : substitute(s);

  // The public reply must never gain a link it didn't ask for. Its whole job is
  // to drive people to the DM; a link in the comments lets everyone take it
  // without ever messaging, which is the opposite of the point.
  const fillPublic = substitute;
  const fillPublicReply = (picked: string | null) => (picked ? fillPublic(picked) : undefined);

  // Button styles: the link waits for the tap, so the first DM carries the text
  // and a button. A campaign without a link has nothing to put behind the
  // button and goes out the old way.
  const buttonFirst = campaign.dmStyle !== undefined && campaign.dmStyle !== "link" && !!linkUrl;
  const linkDm = fillDm(campaign.dmMessage);

  return account.deliver({
    igUserId: comment.igUserId,
    campaignId: campaign.id,
    kind: "private_reply",
    dedupeKey: claimKey,
    commentId: comment.commentId,
    commenterId,
    commenterUsername: comment.commenterUsername,
    mediaId: comment.mediaId,
    message: buttonFirst ? withoutLink(substitute(campaign.dmMessage), linkUrl) : linkDm,
    ...(buttonFirst
      ? {
          body: buttonTemplate(
            withoutLink(substitute(campaign.dmMessage), linkUrl),
            campaign.buttonLabel || db.DM_STYLE_DEFAULTS.buttonLabel,
            stepPayload("get_link", campaign.id),
          ),
          fallbackMessage: linkDm,
        }
      : {}),
    publicReply: fillPublicReply(db.pickPublicReply(campaign.publicReply)),
    successStatus: source === "reconcile" ? "recovered" : "sent",
  });
}

/**
 * The first DM's text in a button style: {link} has already been substituted,
 * so the URL is taken back out — it belongs to the card after the tap.
 */
function withoutLink(text: string, linkUrl: string): string {
  const out = linkUrl ? text.split(linkUrl).join("") : text;
  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Answers a reply to one of the account's stories.
 *
 * Deliberately not folded into handleComment. It shares the matching and the
 * dedupe, but almost none of the reasoning: there is no private reply to spend,
 * no 7-day deadline, no comment to answer publicly under, and the 24-hour window
 * is already open because the reply itself opened it. The one rule that gets
 * stricter is which campaigns are eligible — a campaign pinned to a post is
 * asking about that post, and a story isn't it.
 */
export async function handleStoryReply(
  reply: StoryReplyEvent,
  env: Env,
  host: string,
): Promise<string> {
  // Our own story replies come back when message_echoes is subscribed, and the
  // account can reply to its own story besides.
  if (reply.senderId === reply.igUserId) {
    console.log("skip: story reply is from the connected account");
    return "self";
  }

  const campaigns = await db.activeCampaignsFor(env.DB, reply.igUserId);
  const campaign = campaigns.find(
    (c) =>
      c.storyReplies &&
      c.mediaId === null &&
      matchesKeyword(reply.text, c.keywords, c.matchMode),
  );
  if (!campaign) {
    console.log("skip: no campaign answers story replies for this keyword");
    return "no-match";
  }

  console.log(`matched campaign "${campaign.name}" on a story reply`);

  if (!(await db.getAccountToken(env.DB, env.ENCRYPTION_KEY, reply.igUserId))) {
    console.error(`no usable token for ${reply.igUserId} — reconnect the account`);
    return "no-token";
  }

  // Re-checked at send time: a row written around the save check (old data, or
  // edited in the database) must still not DM an outside link. Raw templates and
  // target only, so a commenter's dotted username can't block their own DM.
  const link = campaign.linkId ? await db.getLink(env.DB, campaign.linkId) : null;
  const badUrl = findDisallowedUrl(
    [campaign.dmMessage, campaign.publicReply],
    link?.targetUrl,
    env.ALLOWED_LINK_DOMAINS,
  );
  if (badUrl) {
    console.error(`skip: campaign ${campaign.id} links outside ALLOWED_LINK_DOMAINS`);
    await db.recordSend(env.DB, {
      campaignId: campaign.id,
      igUserId: reply.igUserId,
      commentId: reply.messageId,
      commenterId: reply.senderId,
      status: "failed",
      error: `link not allowed: ${badUrl}`,
    });
    return "bad-link";
  }

  const account = env.ACCOUNT.get(env.ACCOUNT.idFromName(reply.igUserId));
  // Namespaced so a story id can never collide with a post id under the same
  // campaign. Per-post scope means a reply to each story earns its own answer,
  // which is the same judgement as answering someone twice across two posts.
  const claimKey = db.dedupeKey(campaign, reply.storyId && `story:${reply.storyId}`);

  if (!(await account.claim(claimKey, reply.senderId))) {
    console.log(`skip: already answered ${reply.senderId} for "${campaign.name}"`);
    await db.recordSend(env.DB, {
      campaignId: campaign.id,
      igUserId: reply.igUserId,
      commentId: reply.messageId,
      commenterId: reply.senderId,
      status: "duplicate",
    });
    return "duplicate";
  }

  const wrapped = link !== null && link.tracked !== false;

  if (wrapped && !host) {
    await account.release(claimKey, reply.senderId);
    console.error("skip: tracked link needs a hostname, and none has been seen yet");
    return "no-host";
  }

  const linkUrl = link ? (wrapped ? `https://${host}/l/${link.code}` : link.targetUrl) : "";
  const substitute = (s: string) =>
    s.replace(/\{username\}/g, "there").replace(/\{link\}/g, linkUrl);
  const message = linkUrl && !campaign.dmMessage.includes("{link}")
    ? `${substitute(campaign.dmMessage)}\n\n${linkUrl}`
    : substitute(campaign.dmMessage);

  return account.deliver({
    igUserId: reply.igUserId,
    campaignId: campaign.id,
    kind: "dm",
    recipientId: reply.senderId,
    dedupeKey: claimKey,
    commentId: reply.messageId,
    commenterId: reply.senderId,
    message,
    // No comment to sit under, so nothing public to post. Passing the campaign's
    // public reply here would try to reply to a message id and fail every time.
    successStatus: "sent",
  });
}

/**
 * Automated fetchers only.
 *
 * Deliberately excludes a bare "instagram": Instagram's in-app *browser* puts
 * that in its user-agent too, so matching it discarded real clicks from the
 * majority of traffic. Preview fetches are excluded by requiring
 * Sec-Fetch-Mode: navigate, which is the honest signal — user-agent alone can't
 * tell a fetcher from the app's browser.
 */
const CRAWLERS =
  /facebookexternalhit|facebookcatalog|meta-externalagent|bot\b|crawler|spider|preview|slurp|bingpreview|headless/i;

export function isCrawler(userAgent: string): boolean {
  return userAgent === "" || CRAWLERS.test(userAgent);
}

/**
 * True when the comment carries any of a campaign's keywords. Whole-word
 * matching means "link" won't fire on "linking".
 *
 * Blank entries are dropped rather than matched: in contains mode an empty
 * pattern matches every comment ever posted, which would turn one stray comma in
 * the campaign form into a campaign that DMs everybody.
 */
export function matchesKeyword(
  text: string,
  keywords: readonly string[],
  mode: "whole_word" | "contains" = "whole_word",
): boolean {
  return keywords.some((keyword) => {
    if (keyword.trim() === "") return false;
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return mode === "contains"
      ? new RegExp(escaped, "i").test(text)
      : new RegExp(`(^|\\W)${escaped}(\\W|$)`, "i").test(text);
  });
}

/* ------------------------------------------------------------------- crypto */

function stripPrefix(header: string): string {
  return header.startsWith("sha256=") ? header.slice(7) : header;
}

async function hmacHex(body: ArrayBuffer, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, body);
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* ------------------------------------------------------------------ parsing */

export interface CommentEvent {
  igUserId: string;
  commentId: string;
  mediaId?: string;
  commenterId?: string;
  commenterUsername?: string;
  text: string;
}

function extractComments(payload: InstagramWebhookPayload): CommentEvent[] {
  const events: CommentEvent[] = [];
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "comments") continue;
      const v = change.value;
      if (!v?.id) continue;
      events.push({
        igUserId: entry.id,
        commentId: v.id,
        mediaId: v.media?.id,
        commenterId: v.from?.id,
        commenterUsername: v.from?.username,
        text: v.text ?? "",
      });
    }
  }
  return events;
}

export interface StoryReplyEvent {
  igUserId: string;
  /** Meta's message id. Unique, and the only handle a story reply has. */
  messageId: string;
  senderId: string;
  /** The story replied to. Absent if Meta omits it, which costs per-story dedupe
   *  but shouldn't cost the answer. */
  storyId?: string;
  text: string;
}

/**
 * Story replies out of a `messages` delivery.
 *
 * These arrive under `entry[].messaging[]`, not `entry[].changes[]` — a
 * different array on the same envelope, which is why the comment parser sees
 * nothing in them. An ordinary DM is skipped: `reply_to.story` is what marks a
 * message as an answer to a story rather than someone starting a conversation,
 * and freeply has no business auto-answering the latter.
 */
export function extractStoryReplies(payload: InstagramWebhookPayload): StoryReplyEvent[] {
  const events: StoryReplyEvent[] = [];
  for (const entry of payload.entry ?? []) {
    for (const m of entry.messaging ?? []) {
      // Meta has put is_echo on both the envelope and the message over the
      // years; ours coming back as a fresh lead would be an answer to itself.
      if (m.is_echo || m.message?.is_echo) continue;

      const story = m.message?.reply_to?.story;
      if (!story || !m.message?.mid || !m.sender?.id) continue;

      events.push({
        igUserId: entry.id,
        messageId: m.message.mid,
        senderId: m.sender.id,
        storyId: story.id,
        text: m.message.text ?? "",
      });
    }
  }
  return events;
}

export interface PostbackEvent {
  igUserId: string;
  /** Meta's id for the tap. Unique, and the outbox needs one. */
  messageId: string;
  senderId: string;
  /** The campaign id we put in the Ice Breaker when we published it. */
  campaignId: string;
  /** The question they tapped, for the log. */
  title: string;
}

/**
 * Ice Breaker taps out of a `messaging_postbacks` delivery.
 *
 * The payload is the correlation, not the sender id: it comes back exactly as we
 * published it, so it survives whatever Meta does with id namespaces between the
 * profile API and the webhook. Anything without our prefix belongs to something
 * else and is ignored rather than guessed at.
 */
export function extractPostbacks(payload: InstagramWebhookPayload): PostbackEvent[] {
  const events: PostbackEvent[] = [];
  for (const entry of payload.entry ?? []) {
    for (const m of entry.messaging ?? []) {
      const raw = m.postback?.payload;
      if (!raw?.startsWith(ICE_BREAKER_PREFIX)) continue;

      const campaignId = raw.slice(ICE_BREAKER_PREFIX.length);
      if (!campaignId || !m.sender?.id) continue;

      events.push({
        igUserId: entry.id,
        messageId: m.postback?.mid ?? `${campaignId}:${m.sender.id}:${m.timestamp ?? 0}`,
        senderId: m.sender.id,
        campaignId,
        title: m.postback?.title ?? "",
      });
    }
  }
  return events;
}

/**
 * Answers an Ice Breaker tap.
 *
 * Closest thing Meta permits to messaging a new follower: the prompts appear
 * when someone opens a DM with the account for the first time, which is what
 * following and then tapping Message looks like. The tap is an inbound event, so
 * the 24-hour window is open by the time we're deciding — same as a story reply,
 * and unlike a private reply there's nothing one-shot to protect.
 *
 * Routes by the campaign id in the payload rather than by matching keywords:
 * they tapped a specific question, and which one they tapped is the intent.
 */
export async function handlePostback(
  event: PostbackEvent,
  env: Env,
  host: string,
): Promise<string> {
  if (event.senderId === event.igUserId) return "self";

  const campaign = await db.getCampaign(env.DB, event.campaignId);
  if (!campaign || !campaign.active || campaign.igUserId !== event.igUserId) {
    // A question published before the campaign was deleted, paused, or moved.
    // Meta still shows it until the next publish, so this is reachable.
    console.log(`skip: ice breaker points at no active campaign (${event.campaignId})`);
    return "no-campaign";
  }

  console.log(`matched campaign "${campaign.name}" on ice breaker "${event.title}"`);

  if (!(await db.getAccountToken(env.DB, env.ENCRYPTION_KEY, event.igUserId))) {
    console.error(`no usable token for ${event.igUserId} — reconnect the account`);
    return "no-token";
  }

  // Re-checked at send time: a row written around the save check (old data, or
  // edited in the database) must still not DM an outside link. Raw templates and
  // target only, so a commenter's dotted username can't block their own DM.
  const link = campaign.linkId ? await db.getLink(env.DB, campaign.linkId) : null;
  const badUrl = findDisallowedUrl(
    [campaign.dmMessage, campaign.publicReply],
    link?.targetUrl,
    env.ALLOWED_LINK_DOMAINS,
  );
  if (badUrl) {
    console.error(`skip: campaign ${campaign.id} links outside ALLOWED_LINK_DOMAINS`);
    await db.recordSend(env.DB, {
      campaignId: campaign.id,
      igUserId: event.igUserId,
      commentId: event.messageId,
      commenterId: event.senderId,
      status: "failed",
      error: `link not allowed: ${badUrl}`,
    });
    return "bad-link";
  }

  const account = env.ACCOUNT.get(env.ACCOUNT.idFromName(event.igUserId));
  const claimKey = db.dedupeKey(campaign, "ice-breaker");

  if (!(await account.claim(claimKey, event.senderId))) {
    console.log(`skip: already answered ${event.senderId} for "${campaign.name}"`);
    await db.recordSend(env.DB, {
      campaignId: campaign.id,
      igUserId: event.igUserId,
      commentId: event.messageId,
      commenterId: event.senderId,
      status: "duplicate",
    });
    return "duplicate";
  }

  const wrapped = link !== null && link.tracked !== false;

  if (wrapped && !host) {
    await account.release(claimKey, event.senderId);
    console.error("skip: tracked link needs a hostname, and none has been seen yet");
    return "no-host";
  }

  const linkUrl = link ? (wrapped ? `https://${host}/l/${link.code}` : link.targetUrl) : "";
  const substitute = (s: string) =>
    s.replace(/\{username\}/g, "there").replace(/\{link\}/g, linkUrl);
  const message =
    linkUrl && !campaign.dmMessage.includes("{link}")
      ? `${substitute(campaign.dmMessage)}\n\n${linkUrl}`
      : substitute(campaign.dmMessage);

  return account.deliver({
    igUserId: event.igUserId,
    campaignId: campaign.id,
    kind: "dm",
    recipientId: event.senderId,
    dedupeKey: claimKey,
    commentId: event.messageId,
    commenterId: event.senderId,
    message,
    successStatus: "sent",
  });
}

export interface StepTapEvent {
  igUserId: string;
  /** Meta's id for the tap. */
  messageId: string;
  senderId: string;
  campaignId: string;
  step: TapStep;
}

/**
 * Taps on the buttons a button-style campaign sends, out of a
 * `messaging_postbacks` delivery. Payload: `fstep:<step>:<campaign id>`.
 */
export function extractStepTaps(payload: InstagramWebhookPayload): StepTapEvent[] {
  const events: StepTapEvent[] = [];
  for (const entry of payload.entry ?? []) {
    for (const m of entry.messaging ?? []) {
      const raw = m.postback?.payload;
      if (!raw?.startsWith(STEP_PREFIX) || !m.sender?.id) continue;
      const [step, campaignId] = raw.slice(STEP_PREFIX.length).split(":", 2);
      if ((step !== "get_link" && step !== "check_follow") || !campaignId) continue;
      events.push({
        igUserId: entry.id,
        messageId: m.postback?.mid ?? `${campaignId}:${m.sender.id}:${m.timestamp ?? 0}`,
        senderId: m.sender.id,
        campaignId,
        step,
      });
    }
  }
  return events;
}

/**
 * Answers a tap on a button-style campaign's button.
 *
 * The tap is the person writing to us, so the 24-hour window is open and a card
 * is allowed. At most one card per person per campaign (claimed under
 * `card:<campaign id>`); taps are rate-limited per person per day. For
 * 'button_follow', Meta is asked whether they follow us; a "no" gets the follow
 * prompt (nothing stored), a "can't tell" gets the card rather than leaving
 * someone who asked without the link.
 */
export async function handleStepTap(
  event: StepTapEvent,
  env: Env,
  host: string,
): Promise<string> {
  if (event.senderId === event.igUserId) return "self";

  const campaign = await db.getCampaign(env.DB, event.campaignId);
  if (
    !campaign ||
    !campaign.active ||
    campaign.igUserId !== event.igUserId ||
    (campaign.dmStyle ?? "link") === "link"
  ) {
    console.log(`skip: button points at no active button-style campaign (${event.campaignId})`);
    return "no-campaign";
  }

  const token = await db.getAccountToken(env.DB, env.ENCRYPTION_KEY, event.igUserId);
  if (!token) {
    console.error(`no usable token for ${event.igUserId} — reconnect the account`);
    return "no-token";
  }

  const link = campaign.linkId ? await db.getLink(env.DB, campaign.linkId) : null;
  if (!link) {
    console.error(`skip: campaign ${campaign.id} has no link to put in the card`);
    return "no-link";
  }

  // Same rule as every other send: re-checked here, not only at save. The image
  // is a URL Meta fetches and shows, so it gets the check too.
  const badUrl =
    findDisallowedUrl(
      [
        campaign.dmMessage,
        campaign.publicReply,
        campaign.cardTitle,
        campaign.cardSubtitle,
        campaign.followPrompt,
      ],
      link.targetUrl,
      env.ALLOWED_LINK_DOMAINS,
    ) ?? findDisallowedUrl([], campaign.cardImageUrl, env.ALLOWED_LINK_DOMAINS);
  if (badUrl) {
    console.error(`skip: campaign ${campaign.id} links outside ALLOWED_LINK_DOMAINS`);
    await db.recordSend(env.DB, {
      campaignId: campaign.id,
      igUserId: event.igUserId,
      commentId: event.messageId,
      commenterId: event.senderId,
      status: "failed",
      error: `link not allowed: ${badUrl}`,
    });
    return "bad-link";
  }

  const account = env.ACCOUNT.get(env.ACCOUNT.idFromName(event.igUserId));

  if (!(await account.tapAllowed(`tap:${campaign.id}`, event.senderId, db.TAP_LIMIT_PER_DAY))) {
    console.log(`skip: tap limit reached for ${event.senderId} on campaign ${campaign.id}`);
    return "rate-limited";
  }

  const cardKey = `card:${campaign.id}`;
  const duplicate = async () => {
    console.log(`skip: card already sent to ${event.senderId} for campaign ${campaign.id}`);
    await db.recordSend(env.DB, {
      campaignId: campaign.id,
      igUserId: event.igUserId,
      commentId: event.messageId,
      commenterId: event.senderId,
      status: "duplicate",
    });
    return "duplicate";
  };
  // Checked before the follow check, so a repeat tap costs no profile call.
  if (await account.isClaimed(cardKey, event.senderId)) return duplicate();

  if (campaign.dmStyle === "button_follow") {
    const follows = await getFollowStatus(event.senderId, token);
    if (follows === false) {
      // No log line saying so: together with the tap line above it would record
      // who doesn't follow us. The DO's "sent DM" line is the same for both.
      const prompt = campaign.followPrompt || db.DM_STYLE_DEFAULTS.followPrompt;
      return account.deliver({
        igUserId: event.igUserId,
        campaignId: campaign.id,
        kind: "dm",
        recipientId: event.senderId,
        // Never claimed: the prompt may go out again on a later tap (rate-limited
        // above), and releasing an unclaimed key is a no-op.
        dedupeKey: `prompt:${campaign.id}`,
        commentId: event.messageId,
        commenterId: event.senderId,
        message: prompt,
        body: buttonTemplate(
          prompt,
          campaign.followButtonLabel || db.DM_STYLE_DEFAULTS.followButtonLabel,
          stepPayload("check_follow", campaign.id),
        ),
        skipRecord: true,
        successStatus: "follow_prompt",
      });
    }
    if (follows === null) console.error(`follow check unavailable — sending the card anyway`);
  }

  if (!(await account.claim(cardKey, event.senderId))) return duplicate();

  const wrapped = link.tracked !== false;
  if (wrapped && !host) {
    await account.release(cardKey, event.senderId);
    console.error("skip: tracked link needs a hostname, and none has been seen yet");
    return "no-host";
  }
  const linkUrl = wrapped ? `https://${host}/l/${link.code}` : link.targetUrl;
  const title = campaign.cardTitle || db.DM_STYLE_DEFAULTS.cardTitle;

  return account.deliver({
    igUserId: event.igUserId,
    campaignId: campaign.id,
    kind: "dm",
    recipientId: event.senderId,
    dedupeKey: cardKey,
    commentId: event.messageId,
    commenterId: event.senderId,
    message: title,
    body: cardTemplate({
      title,
      subtitle: campaign.cardSubtitle || db.DM_STYLE_DEFAULTS.cardSubtitle,
      imageUrl: campaign.cardImageUrl || null,
      buttonLabel: campaign.cardButtonLabel || db.DM_STYLE_DEFAULTS.cardButtonLabel,
      url: linkUrl,
    }),
    successStatus: "card_sent",
  });
}

interface InstagramWebhookPayload {
  object?: string;
  entry?: Array<{
    id: string;
    time?: number;
    messaging?: Array<{
      sender?: { id?: string };
      recipient?: { id?: string };
      timestamp?: number;
      is_echo?: boolean;
      postback?: { mid?: string; title?: string; payload?: string };
      message?: {
        mid?: string;
        text?: string;
        is_echo?: boolean;
        reply_to?: { story?: { id?: string; url?: string } };
      };
    }>;
    changes?: Array<{
      field?: string;
      value?: {
        id?: string;
        text?: string;
        media?: { id?: string };
        from?: { id?: string; username?: string };
      };
    }>;
  }>;
}
