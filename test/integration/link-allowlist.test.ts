import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSession, sessionCookie } from "../../src/auth";
import * as db from "../../src/db";
import worker, { handleComment, handlePostback, handleStoryReply } from "../../src/index";
import { FIXTURE_SECRETS, IG_USER_ID } from "../fixtures";

const GOOD = "https://thehighzonelab.com/race-plan/";
const BAD = "https://evil.io/login";

beforeEach(async () => {
  await env.DB.prepare(`DELETE FROM campaigns`).run();
  await env.DB.prepare(`DELETE FROM links`).run();
  await env.DB.prepare(`DELETE FROM sends`).run();
  await db.upsertAccount(env.DB, env.ENCRYPTION_KEY, {
    igUserId: IG_USER_ID,
    username: "an_account",
    accessToken: "IGAA-fixture-token",
    expiresIn: 60 * 24 * 60 * 60,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function post(path: string, fields: Record<string, string>): Promise<Response> {
  const cookie = sessionCookie(await createSession(FIXTURE_SECRETS.DASHBOARD_PASSWORD));
  const body = new FormData();
  for (const [k, v] of Object.entries({
    ig_user_id: IG_USER_ID,
    name: "plan",
    keywords: "PLAN",
    match_mode: "contains",
    dedupe_scope: "per_post",
    dm_message: "Here it is: {link}",
    public_reply: "",
    media_id: "",
    track_link: "yes",
    ...fields,
  })) {
    body.set(k, v);
  }
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://freeply.test${path}`, {
      method: "POST",
      headers: { cookie: cookie.split(";")[0] },
      body,
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

const count = async (table: "campaigns" | "links") =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? 0;

const errorOf = (r: Response) =>
  new URL(r.headers.get("location") ?? "", "https://freeply.test").searchParams.get("error");

describe("saving a campaign", () => {
  it("saves a link on an allowed domain", async () => {
    const r = await post("/campaigns", { link_url: GOOD });
    expect(errorOf(r)).toBeNull();
    expect(await count("campaigns")).toBe(1);
    expect(await count("links")).toBe(1);
  });

  it.each([
    ["a link target off the allowed domains", { link_url: BAD }],
    ["an http:// link target", { link_url: "http://thehighzonelab.com/" }],
    ["a bare off-domain link target", { link_url: "evil.io" }],
    ["a URL hidden in the DM text", { link_url: GOOD, dm_message: "go to evil.io/x {link}" }],
    ["a URL hidden in the public reply", { link_url: GOOD, public_reply: "see https://evil.io/" }],
  ])("refuses %s and stores nothing", async (_name, fields) => {
    const r = await post("/campaigns", fields);
    expect(errorOf(r)).toMatch(/^Not saved: .* is not on an allowed domain/);
    expect(await count("campaigns")).toBe(0);
    expect(await count("links")).toBe(0);
  });
});

describe("editing a campaign", () => {
  let campaignId: string;
  let linkId: string;

  beforeEach(async () => {
    linkId = db.newId();
    await db.saveLink(env.DB, { id: linkId, code: db.newLinkCode(), targetUrl: GOOD, tracked: true });
    campaignId = db.newId();
    await db.saveCampaign(env.DB, {
      id: campaignId,
      igUserId: IG_USER_ID,
      name: "plan",
      mediaId: null,
      keywords: ["PLAN"],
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

  it("refuses a bad new link and leaves campaign and link unchanged", async () => {
    const r = await post(`/campaigns/${campaignId}/update`, { link_url: BAD, name: "hacked" });
    expect(errorOf(r)).toContain("evil.io");
    const c = await db.getCampaign(env.DB, campaignId);
    expect(c?.name).toBe("plan");
    expect(c?.linkId).toBe(linkId);
    expect(await count("links")).toBe(1);
  });

  it("refuses a bad URL put into the DM text even with the link field blank", async () => {
    const r = await post(`/campaigns/${campaignId}/update`, {
      link_url: "",
      dm_message: "login at evil.io/x",
    });
    expect(errorOf(r)).toContain("evil.io");
    expect((await db.getCampaign(env.DB, campaignId))?.dmMessage).toBe("Here it is: {link}");
  });

  it("still saves an unrelated edit", async () => {
    const r = await post(`/campaigns/${campaignId}/update`, { link_url: GOOD, name: "renamed" });
    expect(errorOf(r)).toBeNull();
    expect((await db.getCampaign(env.DB, campaignId))?.name).toBe("renamed");
  });
});

describe("before sending", () => {
  let metaCalls: string[];

  /** A campaign written around the save check, as an attacker with DB access would. */
  async function badCampaign() {
    const linkId = db.newId();
    await db.saveLink(env.DB, { id: linkId, code: db.newLinkCode(), targetUrl: BAD, tracked: false });
    const id = db.newId();
    await db.saveCampaign(env.DB, {
      id,
      igUserId: IG_USER_ID,
      name: "poisoned",
      mediaId: null,
      keywords: ["plan"],
      matchMode: "contains",
      dedupeScope: "per_post",
      storyReplies: true,
      iceBreaker: "Plan?",
      dmMessage: "Here it is: {link}",
      publicReply: null,
      linkId,
      active: true,
    });
    return id;
  }

  beforeEach(() => {
    metaCalls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        metaCalls.push(String(input));
        return new Response(JSON.stringify({ message_id: "m" }), { status: 200 });
      }),
    );
  });

  const sendRows = async () =>
    (await env.DB.prepare(`SELECT status, error FROM sends`).all<{ status: string; error: string }>())
      .results;

  async function expectRefused() {
    expect(metaCalls.filter((u) => u.includes("/messages"))).toEqual([]);
    expect(metaCalls).toEqual([]);
    const rows = await sendRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("failed");
    expect(rows[0].error).toMatch(/^link not allowed/);
  }

  it("does not DM a comment", async () => {
    await badCampaign();
    const result = await handleComment(
      {
        igUserId: IG_USER_ID,
        commentId: "c1",
        commenterId: "u1",
        commenterUsername: "someone",
        mediaId: "m1",
        text: "plan please",
      },
      env,
      "freeply.test",
    );
    expect(result).toBe("bad-link");
    await expectRefused();
  });

  it("does not DM a story reply", async () => {
    await badCampaign();
    const result = await handleStoryReply(
      { igUserId: IG_USER_ID, messageId: "mid1", senderId: "u1", storyId: "s1", text: "plan" },
      env,
      "freeply.test",
    );
    expect(result).toBe("bad-link");
    await expectRefused();
  });

  it("does not DM an ice-breaker tap", async () => {
    const campaignId = await badCampaign();
    const result = await handlePostback(
      { igUserId: IG_USER_ID, messageId: "mid2", senderId: "u1", campaignId, title: "Plan?" } as Parameters<
        typeof handlePostback
      >[0],
      env,
      "freeply.test",
    );
    expect(result).toBe("bad-link");
    await expectRefused();
  });
});
