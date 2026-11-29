import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSession, sessionCookie } from "../../src/auth";
import * as db from "../../src/db";
import worker from "../../src/index";
import { FIXTURE_SECRETS } from "../fixtures";

const TOKEN = "EAAB-secret-system-user-token-123";
const ID1 = "17841400000000001";
const ID2 = "17841400000000002";

let calls: Array<{ url: string; method: string }> = [];
// Username Meta reports per account id; unlisted ids get the defaults below.
let names: Record<string, string> = {};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function stubMeta(assigned: Response | (() => Response)) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = input instanceof URL ? input.toString() : String(input);
      calls.push({ url: u, method: init?.method ?? "GET" });
      if (u.includes("/me/assigned_instagram_accounts")) {
        return typeof assigned === "function" ? assigned() : assigned.clone();
      }
      if (u.includes("graph.instagram.com") && u.includes("/me")) {
        return json(200, { id: "app-scoped", user_id: ID1, username: "igaa_user" });
      }
      if (u.endsWith("/subscribed_apps")) return json(200, { success: true });
      const m = u.match(/v27\.0\/(\d+)\?/);
      if (m) return json(200, { id: m[1], username: names[m[1]] ?? (m[1] === ID1 ? "thehighzonelab" : "second") });
      return json(404, {});
    }),
  );
}

async function post(
  path: string,
  fields: Record<string, string>,
  session = true,
  envOverride: Record<string, string> = {},
) {
  const headers: Record<string, string> = {};
  if (session) {
    headers.cookie = sessionCookie(await createSession(FIXTURE_SECRETS.DASHBOARD_PASSWORD)).split(";")[0];
  }
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://freeply.test${path}`, { method: "POST", headers, body }),
    { ...env, ...envOverride },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

async function callback(envOverride: Record<string, string> = {}) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request("https://freeply.test/auth/callback?code=abc", {
      headers: { cookie: sessionCookie(await createSession(FIXTURE_SECRETS.DASHBOARD_PASSWORD)).split(";")[0] },
    }),
    { ...env, ...envOverride },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

// Mocks the Instagram-login code exchange; /me reports the given username.
function stubOAuth(username: string) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = input instanceof URL ? input.toString() : String(input);
      calls.push({ url: u, method: init?.method ?? "GET" });
      if (u.includes("/oauth/access_token")) return json(200, { access_token: "short", user_id: ID1 });
      if (u.includes("ig_exchange_token")) return json(200, { access_token: "IGAA-long", expires_in: 5184000 });
      if (u.includes("graph.instagram.com") && u.includes("/me")) {
        return json(200, { id: "app-scoped", user_id: ID1, username });
      }
      if (u.endsWith("/subscribed_apps")) return json(200, { success: true });
      return json(404, {});
    }),
  );
}
const subscribed = () => calls.some((c) => c.url.endsWith("/subscribed_apps"));

const rows = async () =>
  (
    await env.DB.prepare(`SELECT ig_user_id, username, token_expires_at FROM accounts ORDER BY ig_user_id`).all<{
      ig_user_id: string;
      username: string;
      token_expires_at: number | null;
    }>()
  ).results;

beforeEach(async () => {
  await env.DB.prepare(`DELETE FROM campaigns`).run();
  await env.DB.prepare(`DELETE FROM accounts`).run();
});

afterEach(() => {
  names = {};
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("POST /accounts/add", () => {
  it("stores an account from a pasted EAA token", async () => {
    stubMeta(json(200, { data: [{ id: ID1 }] }));
    const res = await post("/accounts/add", { access_token: `  ${TOKEN} ` });

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/?tab=settings");
    const r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ ig_user_id: ID1, username: "thehighzonelab", token_expires_at: null });
    expect(await db.getAccountToken(env.DB, env.ENCRYPTION_KEY, ID1)).toBe(TOKEN);
    expect(calls).toContainEqual({
      url: `https://graph.facebook.com/v27.0/${ID1}/subscribed_apps`,
      method: "POST",
    });
  });

  it("stores every assigned account", async () => {
    stubMeta(json(200, { data: [{ id: ID1 }, { id: ID2 }] }));
    await post("/accounts/add", { access_token: TOKEN });
    expect((await rows()).map((r) => r.ig_user_id)).toEqual([ID1, ID2]);
  });

  it("redirects with an error and stores nothing when Meta refuses", async () => {
    stubMeta(json(400, { error: { code: 190, type: "OAuthException", message: "Invalid OAuth access token" } }));
    const res = await post("/accounts/add", { access_token: TOKEN });

    expect(res.status).toBe(302);
    const loc = res.headers.get("location") ?? "";
    expect(loc).toContain("error=");
    expect(loc).not.toContain(TOKEN);
    expect(await rows()).toHaveLength(0);
  });

  it("rejects an empty token without calling Meta", async () => {
    stubMeta(json(200, { data: [] }));
    const res = await post("/accounts/add", { access_token: "   " });

    expect(res.headers.get("location")).toContain("error=");
    expect(calls).toHaveLength(0);
  });

  it("requires a session", async () => {
    stubMeta(json(200, { data: [{ id: ID1 }] }));
    const res = await post("/accounts/add", { access_token: TOKEN }, false);

    expect(res.headers.get("location")).toContain("/login");
    expect(calls).toHaveLength(0);
    expect(await rows()).toHaveLength(0);
  });

  it("never logs or redirects with the token", async () => {
    stubMeta(json(200, { data: [{ id: ID1 }] }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await post("/accounts/add", { access_token: TOKEN });

    const logged = JSON.stringify([...log.mock.calls, ...err.mock.calls]);
    expect(logged).not.toContain(TOKEN);
    expect(res.headers.get("location")).not.toContain(TOKEN);
  });

  it("accepts an IGAA token through graph.instagram.com /me", async () => {
    stubMeta(json(200, { data: [] }));
    const igToken = "IGAA-pasted-token";
    const res = await post("/accounts/add", { access_token: igToken });

    expect(res.headers.get("location")).toBe("/?tab=settings");
    expect(calls.some((c) => c.url.startsWith("https://graph.instagram.com/v23.0/me"))).toBe(true);
    expect((await rows())[0]).toMatchObject({ ig_user_id: ID1, username: "igaa_user" });
    expect(await db.getAccountToken(env.DB, env.ENCRYPTION_KEY, ID1)).toBe(igToken);
  });
});

describe("POST /accounts/add allow-list", () => {
  it("stores nothing and subscribes nothing for a disallowed account", async () => {
    names = { [ID1]: "someone_else" };
    stubMeta(json(200, { data: [{ id: ID1 }] }));
    const res = await post("/accounts/add", { access_token: TOKEN });

    const loc = decodeURIComponent(res.headers.get("location") ?? "");
    expect(loc).toContain("@someone_else is not on the allowed list (ALLOWED_IG_USERNAMES).");
    expect(await rows()).toHaveLength(0);
    expect(subscribed()).toBe(false);
  });

  it("connects only the allowed account of a mixed token and names the refused one", async () => {
    names = { [ID2]: "someone_else" };
    stubMeta(json(200, { data: [{ id: ID1 }, { id: ID2 }] }));
    const res = await post("/accounts/add", { access_token: TOKEN });

    expect((await rows()).map((r) => r.ig_user_id)).toEqual([ID1]);
    expect(subscribed()).toBe(true);
    expect(calls.some((c) => c.url.includes(`/${ID2}/subscribed_apps`))).toBe(false);
    const loc = decodeURIComponent(res.headers.get("location") ?? "");
    expect(loc).toContain("Connected @thehighzonelab. @someone_else is not on the allowed list");
  });

  it("refuses everything when the list is empty", async () => {
    stubMeta(json(200, { data: [{ id: ID1 }] }));
    const res = await post("/accounts/add", { access_token: TOKEN }, true, { ALLOWED_IG_USERNAMES: "" });

    expect(res.headers.get("location")).toContain("error=");
    expect(await rows()).toHaveLength(0);
    expect(subscribed()).toBe(false);
  });

  it("refuses a look-alike username", async () => {
    names = { [ID1]: "thehighzonelab.evil" };
    stubMeta(json(200, { data: [{ id: ID1 }] }));
    await post("/accounts/add", { access_token: TOKEN });
    expect(await rows()).toHaveLength(0);
    expect(await db.getAccountToken(env.DB, env.ENCRYPTION_KEY, ID1)).toBeNull();
  });
});

describe("GET /auth/callback allow-list", () => {
  it("connects an allowed account", async () => {
    stubOAuth("thehighzonelab");
    const res = await callback();

    expect(res.status).toBe(302);
    expect((await rows()).map((r) => r.ig_user_id)).toEqual([ID1]);
    expect(subscribed()).toBe(true);
  });

  it("answers 403 and stores nothing for a disallowed account", async () => {
    stubOAuth("someone_else");
    const res = await callback();

    expect(res.status).toBe(403);
    expect(await res.text()).toBe("@someone_else is not on the allowed list (ALLOWED_IG_USERNAMES). Nothing was stored.");
    expect(await rows()).toHaveLength(0);
    expect(subscribed()).toBe(false);
  });

  it("refuses everything when the list is empty", async () => {
    stubOAuth("thehighzonelab");
    const res = await callback({ ALLOWED_IG_USERNAMES: "" });

    expect(res.status).toBe(403);
    expect(await rows()).toHaveLength(0);
    expect(subscribed()).toBe(false);
  });
});

describe("settings tab", () => {
  it("renders the add-account form", async () => {
    const cookie = sessionCookie(await createSession(FIXTURE_SECRETS.DASHBOARD_PASSWORD)).split(";")[0];
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request("https://freeply.test/?tab=settings", { headers: { cookie } }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(await res.text()).toContain('action="/accounts/add"');
  });
});
