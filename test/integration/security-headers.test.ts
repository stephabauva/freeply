import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { createSession, sessionCookie } from "../../src/auth";
import { CONFIRM_SCRIPT, CONFIRM_SCRIPT_HASH } from "../../src/dashboard";
import * as db from "../../src/db";
import { ESCAPE_SCRIPT, ESCAPE_SCRIPT_HASH, escapePage } from "../../src/escape";
import { sha256Base64 } from "../../src/headers";
import worker from "../../src/index";
import { FIXTURE_SECRETS, IG_USER_ID, UA_INSTAGRAM_ANDROID } from "../fixtures";

const HOSTILE = `x" onmouseover="alert(1)`;
let code: string;

async function get(path: string, init: RequestInit = {}) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://freeply.test${path}`, init), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function dashboard(tab: string) {
  const cookie = sessionCookie(await createSession(FIXTURE_SECRETS.DASHBOARD_PASSWORD)).split(";")[0];
  return get(`/?tab=${tab}`, { headers: { cookie } });
}

beforeAll(async () => {
  await env.DB.prepare(`DELETE FROM campaigns`).run();
  await env.DB.prepare(`DELETE FROM links`).run();
  await db.upsertAccount(env.DB, env.ENCRYPTION_KEY, {
    igUserId: IG_USER_ID,
    username: "an_account",
    accessToken: "IGAA-fixture-token",
    expiresIn: 60 * 24 * 60 * 60,
  });
  const linkId = db.newId();
  code = db.newLinkCode();
  await db.saveLink(env.DB, { id: linkId, code, targetUrl: "https://example.com/x", tracked: true });
  // A second link no campaign uses, so its delete form renders.
  await db.saveLink(env.DB, {
    id: db.newId(),
    code: db.newLinkCode(),
    targetUrl: "https://example.com/unused",
    tracked: true,
  });
  await db.saveCampaign(env.DB, {
    id: db.newId(),
    igUserId: IG_USER_ID,
    name: HOSTILE,
    mediaId: null,
    keywords: ["BIO"],
    matchMode: "contains",
    dedupeScope: "per_post",
    storyReplies: false,
    iceBreaker: null,
    dmMessage: "Here it is: {link}",
    publicReply: null,
    linkId,
    active: true,
  });
});

function expectCommon(res: Response, scriptHash?: string) {
  const csp = res.headers.get("content-security-policy") ?? "";
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("default-src 'none'");
  expect(csp).not.toContain("unsafe-inline'; script");
  expect(csp).not.toContain("unsafe-hashes");
  if (scriptHash) expect(csp).toContain(`script-src 'sha256-${scriptHash}'`);
  else expect(csp).not.toContain("script-src");
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("strict-transport-security")).toBe("max-age=31536000");
  expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
}

describe("script hashes", () => {
  // An edit to a script without updating its hash would silently break the page
  // under CSP, so pin them together.
  it("CONFIRM_SCRIPT_HASH matches CONFIRM_SCRIPT", async () => {
    expect(CONFIRM_SCRIPT_HASH).toBe(await sha256Base64(CONFIRM_SCRIPT));
  });
  it("ESCAPE_SCRIPT_HASH matches ESCAPE_SCRIPT", async () => {
    expect(ESCAPE_SCRIPT_HASH).toBe(await sha256Base64(ESCAPE_SCRIPT));
  });
});

describe("security headers", () => {
  it("login", async () => {
    const res = await get("/login");
    expectCommon(res, CONFIRM_SCRIPT_HASH);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("privacy and data-deletion are script-free and cacheable", async () => {
    for (const path of ["/privacy", "/data-deletion"]) {
      const res = await get(path);
      expectCommon(res);
      expect(res.headers.get("cache-control")).toBeNull();
    }
  });

  it("dashboard", async () => {
    const res = await dashboard("campaigns");
    expectCommon(res, CONFIRM_SCRIPT_HASH);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toContain(`<script>${CONFIRM_SCRIPT}</script>`);
  });

  it("hand-off page", async () => {
    const res = await get(`/l/${code}`, {
      headers: { "user-agent": UA_INSTAGRAM_ANDROID, "sec-fetch-mode": "navigate" },
    });
    expectCommon(res, ESCAPE_SCRIPT_HASH);
    expect(res.headers.get("content-security-policy")).toContain("connect-src 'self'");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toContain(`<script>${ESCAPE_SCRIPT}</script>`);
  });
});

describe("dashboard confirmations", () => {
  it("use data-confirm, with no inline handlers, on every destructive control", async () => {
    let total = 0;
    for (const tab of ["campaigns", "links", "settings"]) {
      const html = await (await dashboard(tab)).text();
      expect(html).not.toMatch(/onsubmit=|onclick=/);
      total += (html.match(/data-confirm="/g) ?? []).length;
    }
    // delete campaign, delete link, disconnect, clear history, forget dedupe
    expect(total).toBeGreaterThanOrEqual(5);
  });

  it("escapes a hostile name inside the attribute", async () => {
    const html = await (await dashboard("campaigns")).text();
    expect(html).toContain(`data-confirm="Delete x&quot; onmouseover=&quot;alert(1)?`);
    expect(html).not.toContain(`" onmouseover=`);
  });
});

describe("hand-off page data block", () => {
  it("cannot be closed by a hostile target URL", async () => {
    const res = escapePage("https://e.com/</script><script>alert(1)</script>&x", UA_INSTAGRAM_ANDROID);
    const html = await res.text();
    const block = html.match(/<script type="application\/json" id="d">([\s\S]*?)<\/script>/)?.[1] ?? "";
    expect(block).not.toMatch(/[<>&]/);
    expect(JSON.parse(block).target).toBe("https://e.com/</script><script>alert(1)</script>&x");
    expect(html).not.toContain("</script><script>alert(1)");
  });
});
