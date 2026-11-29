import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as db from "../../src/db";
import {
  extractPostbacks,
  extractStepTaps,
  handleComment,
  handleStepTap,
  type StepTapEvent,
} from "../../src/index";

/**
 * DM styles: "link" (unchanged), "button" and "button_follow". The first DM of a
 * button style carries a postback button; the tap answers with a card.
 *
 * Every test builds its own account (so its own Durable Object) and its own
 * people, so claims and tap counters can't bleed between tests.
 */

const HOST = "freeply.test";
const GOOD = "https://thehighzonelab.com/race-plan/";
const IMAGE = "https://thehighzonelab.com/cover.png";

let seq = 0;
const uid = (prefix: string) => `${prefix}${Date.now() % 100000}${++seq}`;

/* ---------------------------------------------------------- Meta stub */

interface Req {
  url: string;
  method: string;
  body: any;
  auth: string | null;
}

let reqs: Req[] = [];
/** Responders, replaced per test. */
let sendResponder: (req: Req, n: number) => Response;
let profileResponder: () => Response;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(async () => {
  reqs = [];
  sendResponder = () => json(200, { message_id: "m1" });
  profileResponder = () => json(200, { is_user_follow_business: true });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      const req: Req = { url, method, body, auth: headers.get("authorization") };
      reqs.push(req);
      if (url.endsWith("/replies")) return json(200, { id: "reply_1" });
      if (method === "GET") return profileResponder();
      return sendResponder(req, reqs.filter((r) => r.url.endsWith("/messages")).length);
    }),
  );
  await env.DB.prepare(`DELETE FROM campaigns`).run();
  await env.DB.prepare(`DELETE FROM links`).run();
  await env.DB.prepare(`DELETE FROM sends`).run();
  await env.DB.prepare(`DELETE FROM accounts`).run();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const messages = () => reqs.filter((r) => r.method === "POST" && r.url.endsWith("/messages"));
const profiles = () => reqs.filter((r) => r.method === "GET");
const publicReplies = () => reqs.filter((r) => r.url.endsWith("/replies"));

async function sendRows() {
  const { results } = await env.DB.prepare(
    `SELECT status, commenter_id, comment_id, error FROM sends ORDER BY created_at, rowid`,
  ).all<{ status: string; commenter_id: string; comment_id: string; error: string | null }>();
  return results;
}

/* ---------------------------------------------------------- scenario */

interface Scenario {
  ig: string;
  campaignId: string;
  token: string;
}

async function scenario(
  campaign: Partial<db.Campaign> = {},
  opts: { token?: string; linkTarget?: string; tracked?: boolean; noLink?: boolean } = {},
): Promise<Scenario> {
  const ig = uid("1784140");
  const token = opts.token ?? "EAA-fixture-token";
  await db.upsertAccount(env.DB, env.ENCRYPTION_KEY, {
    igUserId: ig,
    username: "an_account",
    accessToken: token,
    expiresIn: 60 * 24 * 60 * 60,
  });
  let linkId: string | null = null;
  if (!opts.noLink) {
    linkId = db.newId();
    const linkSeq = ++seq;
    await db.saveLink(env.DB, {
      id: linkId,
      code: `c${linkSeq}`,
      targetUrl: opts.linkTarget ?? GOOD,
      tracked: opts.tracked ?? false,
    });
  }
  const campaignId = uid("cmp");
  await db.saveCampaign(env.DB, {
    id: campaignId,
    igUserId: ig,
    name: "plan",
    mediaId: null,
    keywords: ["plan"],
    matchMode: "contains",
    dedupeScope: "per_post",
    storyReplies: false,
    iceBreaker: null,
    dmMessage: "Hi {username}, here it is: {link}",
    publicReply: null,
    linkId,
    active: true,
    ...campaign,
  });
  return { ig, campaignId, token };
}

const comment = (s: Scenario, commenterId: string, commentId = uid("cm")) => ({
  igUserId: s.ig,
  commentId,
  commenterId,
  commenterUsername: "someone",
  mediaId: "media1",
  text: "plan please",
});

const tap = (s: Scenario, senderId: string, over: Partial<StepTapEvent> = {}): StepTapEvent => ({
  igUserId: s.ig,
  messageId: uid("mid"),
  senderId,
  campaignId: s.campaignId,
  step: "get_link",
  ...over,
});

const card = (r: Req) => r.body.message.attachment.payload.elements[0];

/* ================================================================ comments */

describe("first DM by style", () => {
  it("link style is unchanged: plain text with the link", async () => {
    const s = await scenario({ dmStyle: "link" });
    expect(await handleComment(comment(s, uid("p")), env, HOST)).toBe("sent");
    expect(messages()).toHaveLength(1);
    expect(messages()[0].body.message).toEqual({ text: `Hi someone, here it is: ${GOOD}` });
    expect(messages()[0].body.message.attachment).toBeUndefined();
  });

  it("a campaign saved without dmStyle reads back as link", async () => {
    const s = await scenario({});
    expect((await db.getCampaign(env.DB, s.campaignId))?.dmStyle).toBe("link");
    await handleComment(comment(s, uid("p")), env, HOST);
    expect(messages()[0].body.message.text).toContain(GOOD);
  });

  it("button style sends a button template without the link, then the public reply", async () => {
    const s = await scenario({ dmStyle: "button", buttonLabel: "Get the plan", publicReply: "Check your DMs!" });
    expect(await handleComment(comment(s, uid("p")), env, HOST)).toBe("sent");

    expect(messages()).toHaveLength(1);
    const m = messages()[0].body.message;
    expect(m.text).toBeUndefined();
    expect(m.attachment.type).toBe("template");
    expect(m.attachment.payload.template_type).toBe("button");
    expect(m.attachment.payload.text).toBe("Hi someone, here it is:");
    expect(m.attachment.payload.text).not.toContain("http");
    expect(m.attachment.payload.buttons).toEqual([
      { type: "postback", title: "Get the plan", payload: `fstep:get_link:${s.campaignId}` },
    ]);
    expect(JSON.stringify(messages()[0].body)).not.toContain(GOOD);

    expect(publicReplies()).toHaveLength(1);
    expect(publicReplies()[0].body.message).toBe("Check your DMs!");
    expect((await sendRows()).map((r) => r.status)).toEqual(["sent"]);
  });

  it("button_follow style sends the same first DM", async () => {
    const s = await scenario({ dmStyle: "button_follow" });
    expect(await handleComment(comment(s, uid("p")), env, HOST)).toBe("sent");
    const payload = messages()[0].body.message.attachment.payload;
    expect(payload.template_type).toBe("button");
    expect(payload.buttons[0].payload).toBe(`fstep:get_link:${s.campaignId}`);
    // The follow check belongs to the tap, never the comment.
    expect(profiles()).toHaveLength(0);
  });

  it("falls back to the default button label when none is set", async () => {
    const s = await scenario({ dmStyle: "button", buttonLabel: null });
    await handleComment(comment(s, uid("p")), env, HOST);
    expect(messages()[0].body.message.attachment.payload.buttons[0].title).toBe(
      db.DM_STYLE_DEFAULTS.buttonLabel,
    );
  });

  it("works with the Instagram-login token host too", async () => {
    const s = await scenario({ dmStyle: "button" }, { token: "IGAA-fixture-token" });
    expect(await handleComment(comment(s, uid("p")), env, HOST)).toBe("sent");
    expect(messages()[0].url).toContain("graph.instagram.com");
    expect(messages()[0].auth).toBe("Bearer IGAA-fixture-token");
  });

  it("button style without a link sends plain text", async () => {
    const s = await scenario(
      { dmStyle: "button", dmMessage: "Thanks {username}!" },
      { noLink: true },
    );
    expect(await handleComment(comment(s, uid("p")), env, HOST)).toBe("sent");
    expect(messages()).toHaveLength(1);
    expect(messages()[0].body.message).toEqual({ text: "Thanks someone!" });
  });

  it("falls back to the plain link DM when Meta permanently refuses the button", async () => {
    sendResponder = (_req, n) =>
      n === 1
        ? json(400, { error: { code: 100, type: "OAuthException", message: "Invalid parameter" } })
        : json(200, { message_id: "m2" });
    const s = await scenario({ dmStyle: "button" });
    expect(await handleComment(comment(s, uid("p")), env, HOST)).toBe("sent");

    expect(messages()).toHaveLength(2);
    expect(messages()[0].body.message.attachment.payload.template_type).toBe("button");
    expect(messages()[1].body.message).toEqual({ text: `Hi someone, here it is: ${GOOD}` });
    const rows = await sendRows();
    expect(rows.map((r) => r.status)).toEqual(["sent"]);
  });

  it("does not fall back on an auth failure", async () => {
    sendResponder = () =>
      json(401, { error: { code: 190, type: "OAuthException", message: "Invalid OAuth access token" } });
    const s = await scenario({ dmStyle: "button" });
    const result = await handleComment(comment(s, uid("p")), env, HOST);
    expect(result).not.toBe("sent");
    expect(messages()).toHaveLength(1);
  });

  it("a repeat comment from the same person is a duplicate and sends nothing more", async () => {
    const s = await scenario({ dmStyle: "button" });
    const person = uid("p");
    expect(await handleComment(comment(s, person), env, HOST)).toBe("sent");
    expect(await handleComment(comment(s, person), env, HOST)).toBe("duplicate");
    expect(messages()).toHaveLength(1);
    expect((await sendRows()).map((r) => r.status).sort()).toEqual(["duplicate", "sent"]);
  });
});

/* ================================================================ parsing */

describe("extractStepTaps", () => {
  const wrap = (messaging: unknown[]) => ({ object: "instagram", entry: [{ id: "ig1", messaging }] });
  const pb = (payload: string | undefined, sender: string | null = "u1", mid?: string) => ({
    ...(sender ? { sender: { id: sender } } : {}),
    timestamp: 1700000000,
    postback: { ...(mid ? { mid } : {}), ...(payload !== undefined ? { payload } : {}) },
  });

  it("parses get_link and check_follow taps", () => {
    const taps = extractStepTaps(
      wrap([pb("fstep:get_link:cmp1", "u1", "mid1"), pb("fstep:check_follow:cmp2", "u2")]) as any,
    );
    expect(taps).toEqual([
      { igUserId: "ig1", messageId: "mid1", senderId: "u1", campaignId: "cmp1", step: "get_link" },
      {
        igUserId: "ig1",
        messageId: "cmp2:u2:1700000000",
        senderId: "u2",
        campaignId: "cmp2",
        step: "check_follow",
      },
    ]);
  });

  it.each([
    ["an ice-breaker payload", "freeply:cmp1"],
    ["an unknown step", "fstep:other:cmp1"],
    ["a missing campaign id", "fstep:get_link:"],
    ["a missing campaign id and colon", "fstep:get_link"],
    ["an unrelated payload", "hello"],
    ["an empty payload", ""],
  ])("ignores %s", (_n, payload) => {
    expect(extractStepTaps(wrap([pb(payload)]) as any)).toEqual([]);
  });

  it("ignores a tap with no sender and a postback with no payload", () => {
    expect(extractStepTaps(wrap([pb("fstep:get_link:cmp1", null)]) as any)).toEqual([]);
    expect(extractStepTaps(wrap([pb(undefined)]) as any)).toEqual([]);
    expect(extractStepTaps({} as any)).toEqual([]);
  });

  it("extractPostbacks ignores fstep payloads, and extractStepTaps ignores ice breakers", () => {
    const payload = wrap([pb("fstep:get_link:cmp1"), pb("freeply:cmp9")]) as any;
    expect(extractPostbacks(payload).map((p) => p.campaignId)).toEqual(["cmp9"]);
    expect(extractStepTaps(payload).map((p) => p.campaignId)).toEqual(["cmp1"]);
  });
});

/* ================================================================ taps */

describe("handleStepTap: the card", () => {
  it("sends a card with the untracked link target as the button URL", async () => {
    const s = await scenario({
      dmStyle: "button",
      cardTitle: "Your race plan",
      cardSubtitle: "Free PDF",
      cardButtonLabel: "Open plan",
      cardImageUrl: IMAGE,
    });
    const sender = uid("p");
    expect(await handleStepTap(tap(s, sender), env, HOST)).toBe("card_sent");

    expect(messages()).toHaveLength(1);
    const req = messages()[0];
    expect(req.body.recipient).toEqual({ id: sender });
    expect(req.body.message.attachment.payload.template_type).toBe("generic");
    const el = card(req);
    expect(el.title).toBe("Your race plan");
    expect(el.subtitle).toBe("Free PDF");
    expect(el.image_url).toBe(IMAGE);
    expect(el.buttons).toEqual([{ type: "web_url", url: GOOD, title: "Open plan" }]);
    expect((await sendRows()).map((r) => r.status)).toEqual(["card_sent"]);
    // Plain "button" style never asks Meta about follows.
    expect(profiles()).toHaveLength(0);
  });

  it("wraps a tracked link as https://<host>/l/<code>", async () => {
    const s = await scenario({ dmStyle: "button" }, { tracked: true });
    expect(await handleStepTap(tap(s, uid("p")), env, HOST)).toBe("card_sent");
    expect(card(messages()[0]).buttons[0].url).toMatch(new RegExp(`^https://${HOST}/l/c\\d+$`));
  });

  it("uses default texts and omits image_url when cardImageUrl is null", async () => {
    const s = await scenario({ dmStyle: "button", cardImageUrl: null });
    expect(await handleStepTap(tap(s, uid("p")), env, HOST)).toBe("card_sent");
    const el = card(messages()[0]);
    expect(el.title).toBe(db.DM_STYLE_DEFAULTS.cardTitle);
    expect(el.subtitle).toBe(db.DM_STYLE_DEFAULTS.cardSubtitle);
    expect(el.buttons[0].title).toBe(db.DM_STYLE_DEFAULTS.cardButtonLabel);
    expect("image_url" in el).toBe(false);
  });

  it("a second tap is a duplicate and sends no second card", async () => {
    const s = await scenario({ dmStyle: "button" });
    const sender = uid("p");
    expect(await handleStepTap(tap(s, sender), env, HOST)).toBe("card_sent");
    expect(await handleStepTap(tap(s, sender), env, HOST)).toBe("duplicate");
    expect(messages()).toHaveLength(1);
    expect((await sendRows()).map((r) => r.status)).toEqual(["card_sent", "duplicate"]);
  });

  it("a different person still gets their own card", async () => {
    const s = await scenario({ dmStyle: "button" });
    expect(await handleStepTap(tap(s, uid("p")), env, HOST)).toBe("card_sent");
    expect(await handleStepTap(tap(s, uid("p")), env, HOST)).toBe("card_sent");
    expect(messages()).toHaveLength(2);
  });

  it("ignores the account's own taps", async () => {
    const s = await scenario({ dmStyle: "button" });
    expect(await handleStepTap(tap(s, s.ig), env, HOST)).toBe("self");
    expect(reqs).toHaveLength(0);
  });
});

describe("handleStepTap: campaigns that don't qualify", () => {
  it("paused campaign", async () => {
    const s = await scenario({ dmStyle: "button", active: false });
    expect(await handleStepTap(tap(s, uid("p")), env, HOST)).toBe("no-campaign");
    expect(reqs).toHaveLength(0);
  });

  it("link-style campaign", async () => {
    const s = await scenario({ dmStyle: "link" });
    expect(await handleStepTap(tap(s, uid("p")), env, HOST)).toBe("no-campaign");
    expect(reqs).toHaveLength(0);
  });

  it("campaign belonging to another account", async () => {
    const s = await scenario({ dmStyle: "button" });
    const other = { ...s, ig: uid("1784199") };
    await db.upsertAccount(env.DB, env.ENCRYPTION_KEY, {
      igUserId: other.ig,
      username: "second",
      accessToken: "EAA-fixture-token",
      expiresIn: 60 * 24 * 60 * 60,
    });
    expect(await handleStepTap(tap(other, uid("p")), env, HOST)).toBe("no-campaign");
    expect(reqs).toHaveLength(0);
  });

  it("unknown campaign", async () => {
    const s = await scenario({ dmStyle: "button" });
    expect(await handleStepTap(tap(s, uid("p"), { campaignId: "nope" }), env, HOST)).toBe(
      "no-campaign",
    );
    expect(reqs).toHaveLength(0);
  });

  it("button campaign with no link", async () => {
    const s = await scenario({ dmStyle: "button" }, { noLink: true });
    expect(await handleStepTap(tap(s, uid("p")), env, HOST)).toBe("no-link");
    expect(reqs).toHaveLength(0);
  });
});

describe("handleStepTap: follow check", () => {
  it("not following gets a prompt with no `sends` row, then following gets the card, then a duplicate", async () => {
    const s = await scenario({
      dmStyle: "button_follow",
      followPrompt: "Please follow us first",
      followButtonLabel: "Done",
    });
    const sender = uid("p");

    profileResponder = () => json(200, { is_user_follow_business: false });
    expect(await handleStepTap(tap(s, sender), env, HOST)).toBe("follow_prompt");
    expect(profiles()).toHaveLength(1);
    expect(profiles()[0].url).toContain(`/${sender}?fields=is_user_follow_business`);
    expect(profiles()[0].auth).toBe("Bearer EAA-fixture-token");
    expect(messages()).toHaveLength(1);
    const prompt = messages()[0].body.message.attachment.payload;
    expect(prompt.template_type).toBe("button");
    expect(prompt.text).toBe("Please follow us first");
    expect(prompt.buttons).toEqual([
      { type: "postback", title: "Done", payload: `fstep:check_follow:${s.campaignId}` },
    ]);
    expect(await sendRows()).toEqual([]);

    // They follow now and tap the prompt's button.
    profileResponder = () => json(200, { is_user_follow_business: true });
    expect(await handleStepTap(tap(s, sender, { step: "check_follow" }), env, HOST)).toBe(
      "card_sent",
    );
    expect(messages()).toHaveLength(2);
    expect(messages()[1].body.message.attachment.payload.template_type).toBe("generic");

    expect(await handleStepTap(tap(s, sender, { step: "check_follow" }), env, HOST)).toBe(
      "duplicate",
    );
    expect(messages()).toHaveLength(2);
    // A repeat tap costs no profile call.
    expect(profiles()).toHaveLength(2);
    expect((await sendRows()).map((r) => r.status)).toEqual(["card_sent", "duplicate"]);
  });

  it("uses the default follow prompt and label when none are set", async () => {
    const s = await scenario({ dmStyle: "button_follow" });
    profileResponder = () => json(200, { is_user_follow_business: false });
    await handleStepTap(tap(s, uid("p")), env, HOST);
    const prompt = messages()[0].body.message.attachment.payload;
    expect(prompt.text).toBe(db.DM_STYLE_DEFAULTS.followPrompt);
    expect(prompt.buttons[0].title).toBe(db.DM_STYLE_DEFAULTS.followButtonLabel);
  });

  it("a follower gets the card straight away", async () => {
    const s = await scenario({ dmStyle: "button_follow" });
    expect(await handleStepTap(tap(s, uid("p")), env, HOST)).toBe("card_sent");
    expect(messages()).toHaveLength(1);
    expect(messages()[0].body.message.attachment.payload.template_type).toBe("generic");
  });

  it.each([
    ["a non-200 answer", () => json(400, { error: { code: 10, message: "User consent is required" } })],
    ["a server error", () => json(500, { error: { code: 2, message: "boom" } })],
    ["a body without the field", () => json(200, { id: "x" })],
    ["a non-boolean field", () => json(200, { is_user_follow_business: "false" })],
    ["a non-JSON answer", () => new Response("<html>", { status: 200 })],
  ])("sends the card anyway when the profile call gives %s", async (_n, responder) => {
    const s = await scenario({ dmStyle: "button_follow" });
    profileResponder = responder;
    expect(await handleStepTap(tap(s, uid("p")), env, HOST)).toBe("card_sent");
    expect(messages()).toHaveLength(1);
    expect(messages()[0].body.message.attachment.payload.template_type).toBe("generic");
  });

  it("sends the card anyway when the profile call throws", async () => {
    const s = await scenario({ dmStyle: "button_follow" });
    profileResponder = () => {
      throw new Error("network down");
    };
    expect(await handleStepTap(tap(s, uid("p")), env, HOST)).toBe("card_sent");
  });
});

describe("handleStepTap: re-checking links before sending", () => {
  it("refuses a cardImageUrl off the allowed domains and sends nothing", async () => {
    const s = await scenario({ dmStyle: "button", cardImageUrl: "https://evil.io/x.png" });
    expect(await handleStepTap(tap(s, uid("p")), env, HOST)).toBe("bad-link");
    expect(reqs).toHaveLength(0);
    const rows = await sendRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("failed");
    expect(rows[0].error).toMatch(/^link not allowed/);
  });

  it("refuses a bad URL in the card title", async () => {
    const s = await scenario({ dmStyle: "button", cardTitle: "Login at https://evil.io/x" });
    expect(await handleStepTap(tap(s, uid("p")), env, HOST)).toBe("bad-link");
    expect(reqs).toHaveLength(0);
    expect((await sendRows())[0].status).toBe("failed");
  });

  it("refuses a bad URL in the card subtitle and the follow prompt", async () => {
    const a = await scenario({ dmStyle: "button", cardSubtitle: "see evil.io/x" });
    expect(await handleStepTap(tap(a, uid("p")), env, HOST)).toBe("bad-link");
    const b = await scenario({ dmStyle: "button_follow", followPrompt: "go to https://evil.io/" });
    expect(await handleStepTap(tap(b, uid("p")), env, HOST)).toBe("bad-link");
    expect(reqs).toHaveLength(0);
  });

  it("refuses a link target off the allowed domains", async () => {
    const s = await scenario({ dmStyle: "button" }, { linkTarget: "https://evil.io/login" });
    expect(await handleStepTap(tap(s, uid("p")), env, HOST)).toBe("bad-link");
    expect(reqs).toHaveLength(0);
  });

  it("a bad card image does not stop the comment's button DM (the card is a tap-time concern)", async () => {
    const s = await scenario({ dmStyle: "button", cardImageUrl: "https://evil.io/x.png" });
    expect(await handleComment(comment(s, uid("p")), env, HOST)).toBe("sent");
  });
});

describe("handleStepTap: rate limit", () => {
  it("acts on five taps a day per person per campaign, then refuses", async () => {
    const s = await scenario({ dmStyle: "button_follow" });
    const sender = uid("p");
    profileResponder = () => json(200, { is_user_follow_business: false });

    const results: string[] = [];
    for (let i = 0; i < db.TAP_LIMIT_PER_DAY + 1; i++) {
      results.push(await handleStepTap(tap(s, sender), env, HOST));
    }
    expect(results.slice(0, db.TAP_LIMIT_PER_DAY)).toEqual(
      Array(db.TAP_LIMIT_PER_DAY).fill("follow_prompt"),
    );
    expect(results[db.TAP_LIMIT_PER_DAY]).toBe("rate-limited");
    expect(messages()).toHaveLength(db.TAP_LIMIT_PER_DAY);
    expect(profiles()).toHaveLength(db.TAP_LIMIT_PER_DAY);

    // Someone else is unaffected.
    expect(await handleStepTap(tap(s, uid("p")), env, HOST)).toBe("follow_prompt");
  });
});

describe("AccountDO helpers", () => {
  it("isClaimed reads without claiming", async () => {
    const acc = env.ACCOUNT.get(env.ACCOUNT.idFromName(uid("do")));
    expect(await acc.isClaimed("k", "u")).toBe(false);
    expect(await acc.isClaimed("k", "u")).toBe(false);
    expect(await acc.claim("k", "u")).toBe(true);
    expect(await acc.isClaimed("k", "u")).toBe(true);
    expect(await acc.isClaimed("k", "other")).toBe(false);
    expect(await acc.isClaimed("k2", "u")).toBe(false);
  });

  it("tapAllowed counts per key and person", async () => {
    const acc = env.ACCOUNT.get(env.ACCOUNT.idFromName(uid("do")));
    const r = [];
    for (let i = 0; i < 4; i++) r.push(await acc.tapAllowed("t", "u", 3));
    expect(r).toEqual([true, true, true, false]);
    expect(await acc.tapAllowed("t", "v", 3)).toBe(true);
    expect(await acc.tapAllowed("t2", "u", 3)).toBe(true);
  });
});

/* ================================================================ logs */

describe("logs", () => {
  it("never carry card, prompt or follow-status text", async () => {
    const lines: string[] = [];
    for (const m of ["log", "error", "warn", "info", "debug"] as const) {
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
        lines.push(
          args
            .map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : typeof a === "string" ? a : JSON.stringify(a)))
            .join(" "),
        );
      });
    }
    const TITLE = "card-title-marker-77aa";
    const SUB = "card-subtitle-marker-88bb";
    const PROMPT = "follow-prompt-marker-99cc";
    const BTN = "button-label-marker-11dd";
    const s = await scenario({
      dmStyle: "button_follow",
      cardTitle: TITLE,
      cardSubtitle: SUB,
      followPrompt: PROMPT,
      cardButtonLabel: BTN,
      followButtonLabel: BTN,
      cardImageUrl: IMAGE,
    });
    const sender = uid("p");

    profileResponder = () => json(200, { is_user_follow_business: false });
    expect(await handleStepTap(tap(s, sender), env, HOST)).toBe("follow_prompt");
    profileResponder = () => json(200, { is_user_follow_business: true });
    expect(await handleStepTap(tap(s, sender), env, HOST)).toBe("card_sent");
    expect(await handleStepTap(tap(s, sender), env, HOST)).toBe("duplicate");
    // And a failed profile call.
    const s2 = await scenario({ dmStyle: "button_follow", cardTitle: TITLE, followPrompt: PROMPT });
    profileResponder = () => json(500, { error: { code: 2, message: "boom" } });
    await handleStepTap(tap(s2, uid("p")), env, HOST);

    expect(lines.length).toBeGreaterThan(0);
    const all = lines.join("\n");
    for (const marker of [TITLE, SUB, PROMPT, BTN, "marker-77aa", "marker-99cc", IMAGE, GOOD]) {
      expect(all).not.toContain(marker);
    }
    // Follow status is used on the spot and never written down.
    expect(all).not.toMatch(/is_user_follow_business/);
    expect(all).not.toMatch(/follows?\s*[:=]\s*(true|false)/i);
    expect(all).not.toMatch(/\b(not following|does not follow|doesn't follow)\b/i);
  });
});
