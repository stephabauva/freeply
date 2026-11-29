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
      if (m) return json(200, { id: m[1], username: m[1] === ID1 ? "thehighzonelab" : "second" });
      return json(404, {});
    }),
  );
}

async function post(path: string, fields: Record<string, string>, session = true) {
  const headers: Record<string, string> = {};
  if (session) {
    headers.cookie = sessionCookie(await createSession(FIXTURE_SECRETS.DASHBOARD_PASSWORD)).split(";")[0];
  }
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://freeply.test${path}`, { method: "POST", headers, body }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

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
