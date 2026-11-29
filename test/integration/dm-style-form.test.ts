import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createSession, sessionCookie } from "../../src/auth";
import * as db from "../../src/db";
import worker from "../../src/index";
import { FIXTURE_SECRETS, IG_USER_ID } from "../fixtures";

const GOOD = "https://thehighzonelab.com/race-plan/";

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

async function cookieHeader(): Promise<string> {
  return sessionCookie(await createSession(FIXTURE_SECRETS.DASHBOARD_PASSWORD)).split(";")[0];
}

async function post(path: string, fields: Record<string, string>): Promise<Response> {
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
      headers: { cookie: await cookieHeader() },
      body,
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

async function get(path: string): Promise<string> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://freeply.test${path}`, { headers: { cookie: await cookieHeader() } }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response.text();
}

const count = async (table: "campaigns" | "links") =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? 0;

const errorOf = (r: Response) =>
  new URL(r.headers.get("location") ?? "", "https://freeply.test").searchParams.get("error");

async function onlyCampaign(): Promise<db.Campaign> {
  const row = await env.DB.prepare(`SELECT id FROM campaigns`).first<{ id: string }>();
  return (await db.getCampaign(env.DB, row!.id))!;
}

describe("DM style on save", () => {
  it("saves the link style by default and keeps submitted texts", async () => {
    const r = await post("/campaigns", { link_url: GOOD, button_label: "Hi" });
    expect(errorOf(r)).toBeNull();
    const c = await onlyCampaign();
    expect(c.dmStyle).toBe("link");
    expect(c.buttonLabel).toBe("Hi");
    expect(c.cardImageUrl).toBeNull();
  });

  it("saves the button style with its fields", async () => {
    const r = await post("/campaigns", {
      link_url: GOOD,
      dm_style: "button",
      button_label: " Get it ",
      card_title: "Race plan",
      card_subtitle: "Free PDF",
      card_button_label: "Open",
      card_image_url: "https://thehighzonelab.com/img/card.png",
    });
    expect(errorOf(r)).toBeNull();
    const c = await onlyCampaign();
    expect(c).toMatchObject({
      dmStyle: "button",
      buttonLabel: "Get it",
      cardTitle: "Race plan",
      cardSubtitle: "Free PDF",
      cardButtonLabel: "Open",
      cardImageUrl: "https://thehighzonelab.com/img/card.png",
      followPrompt: null,
    });
  });

  it("saves the button + follow style with the follow fields", async () => {
    await post("/campaigns", {
      link_url: GOOD,
      dm_style: "button_follow",
      follow_prompt: "Follow first please",
      follow_button_label: "Done",
    });
    expect(await onlyCampaign()).toMatchObject({
      dmStyle: "button_follow",
      followPrompt: "Follow first please",
      followButtonLabel: "Done",
    });
  });

  it("refuses a button style without a link and stores nothing", async () => {
    const r = await post("/campaigns", { dm_style: "button" });
    expect(errorOf(r)).toBe("Not saved: Button first needs a link to put in the card.");
    expect(await count("campaigns")).toBe(0);
    expect(await count("links")).toBe(0);
  });

  it("refuses a too-long button label and stores nothing", async () => {
    const r = await post("/campaigns", {
      link_url: GOOD,
      dm_style: "button",
      button_label: "x".repeat(21),
    });
    expect(errorOf(r)).toBe("Not saved: Button label is longer than 20 characters.");
    expect(await count("campaigns")).toBe(0);
    expect(await count("links")).toBe(0);
  });

  it("refuses an image on a disallowed domain", async () => {
    const r = await post("/campaigns", {
      link_url: GOOD,
      dm_style: "button",
      card_image_url: "https://evil.io/x.png",
    });
    expect(errorOf(r)).toMatch(/^Not saved: .*evil\.io.* is not on an allowed domain/);
    expect(await count("campaigns")).toBe(0);
    expect(await count("links")).toBe(0);
  });

  it("refuses an http:// image", async () => {
    const r = await post("/campaigns", {
      link_url: GOOD,
      dm_style: "button",
      card_image_url: "http://thehighzonelab.com/x.png",
    });
    expect(errorOf(r)).toMatch(/^Not saved: /);
    expect(await count("campaigns")).toBe(0);
  });

  it("refuses a URL hidden in the card title", async () => {
    const r = await post("/campaigns", {
      link_url: GOOD,
      dm_style: "button",
      card_title: "see evil.io/x",
    });
    expect(errorOf(r)).toMatch(/not on an allowed domain/);
    expect(await count("campaigns")).toBe(0);
  });

  it("derives og.png from the link page when the image is blank", async () => {
    await post("/campaigns", { link_url: GOOD, dm_style: "button" });
    expect((await onlyCampaign()).cardImageUrl).toBe("https://thehighzonelab.com/race-plan/og.png");
  });

  it("stores no image when the link path doesn't end in a slash", async () => {
    await post("/campaigns", { link_url: "https://thehighzonelab.com/plan", dm_style: "button" });
    expect((await onlyCampaign()).cardImageUrl).toBeNull();
  });

  it("keeps style and texts on update", async () => {
    await post("/campaigns", {
      link_url: GOOD,
      dm_style: "button_follow",
      button_label: "Get it",
      follow_prompt: "Follow first",
    });
    const c = await onlyCampaign();
    // The edit form posts back what it prefilled.
    const r = await post(`/campaigns/${c.id}/update`, {
      link_url: GOOD,
      dm_style: "button_follow",
      button_label: "Get it",
      follow_prompt: "Follow first",
      card_image_url: c.cardImageUrl ?? "",
      name: "renamed",
    });
    expect(errorOf(r)).toBeNull();
    const after = await onlyCampaign();
    expect(after).toMatchObject({
      name: "renamed",
      dmStyle: "button_follow",
      buttonLabel: "Get it",
      followPrompt: "Follow first",
      cardImageUrl: "https://thehighzonelab.com/race-plan/og.png",
    });
    expect(await count("links")).toBe(1);
  });

  it("refuses switching to a button style while removing the link, changing nothing", async () => {
    await post("/campaigns", { link_url: GOOD });
    const c = await onlyCampaign();
    const r = await post(`/campaigns/${c.id}/update`, { dm_style: "button", remove_link: "1" });
    expect(errorOf(r)).toBe("Not saved: Button first needs a link to put in the card.");
    const after = await onlyCampaign();
    expect(after.dmStyle).toBe("link");
    expect(after.linkId).toBe(c.linkId);
  });

  it("reads a campaign saved without dmStyle back as link", async () => {
    await db.saveCampaign(env.DB, {
      id: "old",
      igUserId: IG_USER_ID,
      name: "old",
      mediaId: null,
      keywords: ["x"],
      matchMode: "contains",
      dedupeScope: "per_post",
      storyReplies: false,
      iceBreaker: null,
      dmMessage: "hi",
      publicReply: null,
      linkId: null,
      active: true,
      createdAt: 0,
    });
    expect((await db.getCampaign(env.DB, "old"))?.dmStyle).toBe("link");
  });
});

describe("DM style in the dashboard", () => {
  it("prefills the new-campaign form with the defaults", async () => {
    const html = await get("/?tab=campaigns");
    const d = db.DM_STYLE_DEFAULTS;
    expect(html).toContain(`name="dm_style" value="link" checked`);
    expect(html).toContain(`name="button_label" maxlength="20" value="${d.buttonLabel}"`);
    expect(html).toContain(`value="${d.cardTitle}"`);
    expect(html).toContain(`value="${d.cardSubtitle}"`);
    expect(html).toContain(`value="${d.cardButtonLabel}"`);
    expect(html).toContain(`value="${d.followButtonLabel}"`);
    expect(html).toContain(`>${d.followPrompt}</textarea>`);
    expect(html).toMatch(/name="card_image_url"[^>]*value=""/);
  });

  it("shows the style tag and a preview, escaped, with no new script", async () => {
    const before = (await get("/?tab=campaigns")).match(/<script/g)?.length ?? 0;
    await post("/campaigns", {
      link_url: GOOD,
      dm_style: "button_follow",
      card_title: "<b>Bold</b>",
    });
    const html = await get("/?tab=campaigns");
    expect(html).toContain("button + follow");
    expect(html).toContain("After the tap: card — &lt;b&gt;Bold&lt;/b&gt;");
    expect(html).toContain("Not following:");
    expect(html).not.toContain("<b>Bold</b>");
    expect(html.match(/<script/g)?.length ?? 0).toBe(before);
  });
});
