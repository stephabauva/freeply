import { env } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as db from "../../src/db";
import { handleComment } from "../../src/index";
import { IG_USER_ID } from "../fixtures";

const LINES = ["Sent, check your DMs", "On its way, look in your DMs", "Done, DM incoming"];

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

it("posts one of the public reply lines, not the whole field", async () => {
  await db.saveCampaign(env.DB, {
    id: "rot",
    igUserId: IG_USER_ID,
    name: "rot",
    mediaId: null,
    keywords: ["plan"],
    matchMode: "contains",
    dedupeScope: "per_post",
    storyReplies: false,
    iceBreaker: null,
    dmMessage: "Here you go",
    publicReply: `${LINES[0]}\n\n${LINES[1]}\n${LINES[2]}\n`,
    linkId: null,
    active: true,
    createdAt: 0,
  });
  const publicBodies: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof URL ? input.toString() : input);
      if (url.endsWith("/replies")) {
        publicBodies.push(String(init?.body));
        return new Response(JSON.stringify({ id: "reply_1" }), { status: 200 });
      }
      return new Response(JSON.stringify({ message_id: "mid" }), { status: 200 });
    }),
  );

  const result = await handleComment(
    {
      igUserId: IG_USER_ID,
      commentId: "c-rot",
      commenterId: "u1",
      commenterUsername: "someone",
      mediaId: "m1",
      text: "plan please",
    },
    env,
    "freeply.test",
  );
  expect(result).toBe("sent");
  expect(publicBodies).toHaveLength(1);
  const matched = LINES.filter((l) => publicBodies[0].includes(l));
  expect(matched).toHaveLength(1);
  expect(publicBodies[0]).not.toContain("\\n\\n");
});
