import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getMediaStats,
  getRecentMedia,
  listRecentComments,
  listRecentMedia,
  publishIceBreakers,
  replyToComment,
  sendMessage,
  sendPrivateReply,
  subscribeToComments,
} from "../../src/instagram";

const IG_ID = "17841400000000001";
const ib = [{ question: "Hi?", payload: "freeply:1" }];

type Call = (token: string) => Promise<unknown>;
const calls: Array<[string, Call, string, string?]> = [
  ["sendPrivateReply", (t) => sendPrivateReply(IG_ID, "c1", "x", t), `/${IG_ID}/messages`],
  ["sendMessage", (t) => sendMessage(IG_ID, "r1", "x", t), `/${IG_ID}/messages`],
  ["replyToComment", (t) => replyToComment("c1", "x", t), "/c1/replies"],
  ["subscribeToComments", (t) => subscribeToComments(IG_ID, t), `/${IG_ID}/subscribed_apps`],
  ["getRecentMedia", (t) => getRecentMedia(IG_ID, t, 5), `/${IG_ID}/media`],
  ["listRecentMedia", (t) => listRecentMedia(IG_ID, t, 5), `/${IG_ID}/media`],
  ["listRecentComments", (t) => listRecentComments("m1", t, 5), "/m1/comments"],
  ["getMediaStats", (t) => getMediaStats("m1", t), "/m1"],
  ["publishIceBreakers (set)", (t) => publishIceBreakers(IG_ID, ib, t), `/${IG_ID}/messenger_profile`, "POST"],
  ["publishIceBreakers (clear)", (t) => publishIceBreakers(IG_ID, [], t), `/${IG_ID}/messenger_profile`, "DELETE"],
];

const hosts = [
  ["EAA-test-token", "https://graph.facebook.com/v27.0"],
  ["IGAA-test-token", "https://graph.instagram.com/v23.0"],
] as const;

afterEach(() => vi.unstubAllGlobals());

describe("graph host selection", () => {
  for (const [token, base] of hosts) {
    describe(token, () => {
      for (const [name, call, path, method] of calls) {
        it(`${name} -> ${base}${path}`, async () => {
          const seen: Array<{ url: string; method?: string }> = [];
          vi.stubGlobal(
            "fetch",
            vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
              seen.push({ url: input instanceof URL ? input.toString() : String(input), method: init?.method });
              return new Response("{}", { status: 200 });
            }),
          );
          await call(token);
          expect(seen.length).toBeGreaterThan(0);
          for (const { url } of seen) {
            expect(url.startsWith(`${base}${path}`)).toBe(true);
            expect(url).not.toContain("/me/");
          }
          if (method) expect(seen[0].method).toBe(method);
          if (method === "DELETE") {
            expect(new URL(seen[0].url).searchParams.get("platform")).toBe("instagram");
          }
        });
      }
    });
  }
});
