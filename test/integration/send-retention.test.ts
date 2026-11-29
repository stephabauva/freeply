import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pruneSendLog, scheduled, TOKEN_REFRESH_CRON } from "../../src/cron";
import * as db from "../../src/db";
import { IG_USER_ID } from "../fixtures";

/**
 * The send log holds commenters' Instagram IDs and usernames, so it is deleted
 * after 30 days. The risk is the cron wiring as much as the query: a prune that
 * only runs when a token is due, or that dies with a failed refresh, quietly
 * keeps personal data past what the privacy page promises.
 */

const DAY = 86_400_000;

async function send(commentId: string, ageDays: number): Promise<void> {
  await db.recordSend(env.DB, {
    campaignId: "camp-1",
    igUserId: IG_USER_ID,
    commentId,
    commenterId: `commenter-${commentId}`,
    commenterUsername: `user_${commentId}`,
    status: "sent",
  });
  await env.DB.prepare(`UPDATE sends SET created_at = ? WHERE comment_id = ?`)
    .bind(Date.now() - ageDays * DAY, commentId)
    .run();
}

async function remaining(): Promise<string[]> {
  const { results } = await env.DB.prepare(`SELECT comment_id FROM sends ORDER BY comment_id`).all<{
    comment_id: string;
  }>();
  return results.map((r) => r.comment_id);
}

const controller = (cron: string) => ({ cron }) as ScheduledController;

beforeEach(async () => {
  await env.DB.prepare(`DELETE FROM sends`).run();
  await env.DB.prepare(`DELETE FROM accounts`).run();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("send log retention", () => {
  it("deletes rows older than 30 days and keeps the rest", async () => {
    await send("old", 31);
    await send("recent", 29);
    await send("fresh", 0);

    expect(await pruneSendLog(env)).toBe(1);
    expect(await remaining()).toEqual(["fresh", "recent"]);
  });

  it("prunes on the token cron even when no token is due", async () => {
    await send("old", 40);
    await send("fresh", 0);

    await scheduled(controller(TOKEN_REFRESH_CRON), env);

    expect(await remaining()).toEqual(["fresh"]);
  });

  it("does not prune on the reconcile cron", async () => {
    await send("old", 40);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}")),
    );

    await scheduled(controller("*/15 * * * *"), env);

    expect(await remaining()).toEqual(["old"]);
  });

  it("still prunes when the token refresh throws", async () => {
    await send("old", 40);
    vi.spyOn(db, "accountsDueForRefresh").mockRejectedValue(new Error("d1 unavailable"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    await scheduled(controller(TOKEN_REFRESH_CRON), env);

    expect(await remaining()).toEqual([]);
  });

  it("still refreshes when the prune throws", async () => {
    const due = vi.spyOn(db, "accountsDueForRefresh");
    vi.spyOn(db, "pruneSends").mockRejectedValue(new Error("d1 unavailable"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(scheduled(controller(TOKEN_REFRESH_CRON), env)).resolves.toBeUndefined();
    expect(due).toHaveBeenCalled();
  });
});
