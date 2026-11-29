import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createSession, sessionCookie } from "../../src/auth";
import worker from "../../src/index";
import { FIXTURE_SECRETS } from "../fixtures";

async function get(path: string, init: RequestInit = {}) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://freeply.test${path}`, { redirect: "manual", ...init }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

describe("x-content-type-options on every response", () => {
  it("403 from a webhook verification with the wrong token", async () => {
    const res = await get(
      "/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=123",
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("404 for an unknown path", async () => {
    // Unauthenticated, unknown paths redirect to /login; the 404 is behind the session.
    const cookie = sessionCookie(await createSession(FIXTURE_SECRETS.DASHBOARD_PASSWORD)).split(";")[0];
    const res = await get("/no-such-page", { headers: { cookie } });
    expect(res.status).toBe(404);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("302 to /login for an unauthenticated dashboard request", async () => {
    const res = await get("/");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/login");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("HTML pages keep exactly one nosniff and their CSP", async () => {
    const res = await get("/privacy");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });
});
