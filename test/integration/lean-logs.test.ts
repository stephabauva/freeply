import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as db from "../../src/db";
import worker from "../../src/index";
import { FIXTURE_SECRETS, IG_USER_ID } from "../fixtures";

/**
 * Worker logs are a second copy of personal data that the 30-day retention and
 * the privacy page don't cover. A log line may name events, outcomes and ids —
 * never what a person wrote, who they are, or what browser they used.
 */

const COMMENT_TEXT = "PLAN secret-comment-text-7f3a";
const USERNAME = "marker_username_9b1c";
const STORY_TEXT = "PLAN story-reply-text-4d2e";
const DM_MARKER = "dm-message-marker-5e8f";
const PUBLIC_MARKER = "public-reply-marker-1a6c";
const UA_MARKER = "Marker-UA/1.0 zz-ua-marker";
const BODY_MARKER = "unknown-field-body-marker-8c0d";
const MARKERS = [
  COMMENT_TEXT,
  "secret-comment-text-7f3a",
  USERNAME,
  STORY_TEXT,
  "story-reply-text-4d2e",
  DM_MARKER,
  PUBLIC_MARKER,
  UA_MARKER,
  "zz-ua-marker",
  BODY_MARKER,
];

const COMMENT_ID = "18001234567890123";
const MEDIA_ID = "17900000000000001";
const COMMENTER = "78901234567890123";
const SENDER = "3001881596673527";

const METHODS = ["log", "error", "warn", "info", "debug"] as const;
let lines: string[] = [];

const show = (arg: unknown): string => {
  if (arg instanceof Error) return `${arg.name}: ${arg.message}\n${arg.stack ?? ""}`;
  if (typeof arg === "string") return arg;
  try {
    return JSON.stringify(arg) ?? String(arg);
  } catch {
    return String(arg);
  }
};

beforeEach(async () => {
  lines = [];
  for (const m of METHODS) {
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(show).join(" "));
    });
  }
  await env.DB.prepare(`DELETE FROM campaigns`).run();
  await db.upsertAccount(env.DB, env.ENCRYPTION_KEY, {
    igUserId: IG_USER_ID,
    username: "cash.builds",
    accessToken: "IGAA-fixture-token",
    expiresIn: 60 * 24 * 60 * 60,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      const body = url.endsWith("/replies") ? { id: "reply_1" } : { message_id: "mid_sent" };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function campaign(over: Partial<db.Campaign> = {}) {
  await db.saveCampaign(env.DB, {
    id: db.newId(),
    igUserId: IG_USER_ID,
    name: "lean campaign",
    mediaId: null,
    keywords: ["plan"],
    matchMode: "whole_word",
    dedupeScope: "per_post",
    storyReplies: true,
    iceBreaker: null,
    dmMessage: `Here you go ${DM_MARKER}`,
    publicReply: `check your DMs ${PUBLIC_MARKER}`,
    linkId: null,
    active: true,
    ...over,
  });
}

async function sign(body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(FIXTURE_SECRETS.INSTAGRAM_APP_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return `sha256=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Sends a signed webhook and waits for everything it kicked off, DO included. */
async function deliver(payload: unknown): Promise<Response> {
  const body = JSON.stringify(payload);
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request("https://freeply.test/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": await sign(body),
        "user-agent": UA_MARKER,
      },
      body,
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

function expectNoMarkers() {
  const logged = lines.join("\n");
  for (const marker of MARKERS) expect(logged, `leaked ${marker}`).not.toContain(marker);
}

const commentPayload = (id: string, text = COMMENT_TEXT) => ({
  object: "instagram",
  entry: [
    {
      id: IG_USER_ID,
      time: 1753300000,
      changes: [
        {
          field: "comments",
          value: {
            id,
            text,
            media: { id: MEDIA_ID },
            from: { id: COMMENTER, username: USERNAME },
          },
        },
      ],
    },
  ],
});

describe("logs carry ids and outcomes, never personal text", () => {
  it("a comment that matches and is sent", async () => {
    await campaign();
    expect((await deliver(commentPayload(COMMENT_ID))).status).toBe(200);

    // Positive checks first, so passing can't mean "logged nothing". The "sent"
    // line comes from the Durable Object, which runs in this isolate.
    expect(lines.some((l) => l.includes(COMMENT_ID) && l.startsWith("comment "))).toBe(true);
    expect(lines.some((l) => l.startsWith("sent ") && l.includes(COMMENT_ID))).toBe(true);
    expect(lines.some((l) => l.includes("posted public reply"))).toBe(true);
    expectNoMarkers();
  });

  it("a comment that matches no campaign", async () => {
    await campaign({ keywords: ["something-else"] });
    await deliver(commentPayload("18001234567890124"));

    expect(lines.some((l) => l.includes("skip: no campaign matched"))).toBe(true);
    expectNoMarkers();
  });

  it("a story reply", async () => {
    await campaign();
    await deliver({
      object: "instagram",
      entry: [
        {
          id: IG_USER_ID,
          time: 1753300000,
          messaging: [
            {
              sender: { id: SENDER },
              recipient: { id: IG_USER_ID },
              timestamp: 1753300000000,
              message: {
                mid: "mid_story_1",
                text: STORY_TEXT,
                reply_to: { story: { id: "17948132847250967", url: `https://x/${UA_MARKER}` } },
              },
            },
          ],
        },
      ],
    });

    expect(lines.some((l) => l.startsWith("story reply") && l.includes("mid_story_1"))).toBe(true);
    expectNoMarkers();
  });

  it("a delivery with a shape we don't act on logs its field names, not its body", async () => {
    await deliver({
      object: "instagram",
      entry: [
        {
          id: IG_USER_ID,
          changes: [{ field: "mystery_field", value: { text: BODY_MARKER, username: USERNAME } }],
          messaging: [{ sender: { id: SENDER }, read: { mid: BODY_MARKER }, timestamp: 1 }],
        },
      ],
    });

    const line = lines.find((l) => l.includes("nothing we act on")) ?? "";
    expect(line).toContain("mystery_field");
    expect(line).toContain("object: instagram");
    expect(line).toContain("messaging keys: [sender, read, timestamp]");
    expectNoMarkers();
  });

  it("a link click with a user agent", async () => {
    const code = db.newLinkCode();
    await db.saveLink(env.DB, { id: db.newId(), code, targetUrl: "https://example.com/guide" });
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request(`https://freeply.test/l/${code}`, {
        headers: { "user-agent": UA_MARKER, "sec-fetch-mode": "navigate" },
      }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(302);
    expect(lines.some((l) => l.includes(`link ${code}`) && l.includes("sec-fetch-mode=navigate"))).toBe(
      true,
    );
    expectNoMarkers();
  });
});
