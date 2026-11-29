import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import { dataDeletionPage, privacyPage } from "../../src/pages";

async function get(path: string) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://freeply.test${path}`), env, ctx);
  await waitOnExecutionContext(ctx);
  return res.text();
}

describe("privacy pages", () => {
  it("/privacy states what is stored, for how long, and links the site policy", async () => {
    const body = await get("/privacy");
    expect(body).toContain(`href="https://site.example.test/privacy/"`);
    expect(body).toContain("30 days");
    expect(body).toContain("not stored");
    expect(body).toContain("aggregate click count");
  });

  it("/data-deletion links the site policy and no longer claims comment text is held", async () => {
    const body = await get("/data-deletion");
    expect(body).toContain(`href="https://site.example.test/privacy/"`);
    expect(body).not.toContain("the comment that triggered");
  });

  it("renders no main-policy sentence when the URL is empty", async () => {
    expect(await privacyPage("op", "h").text()).not.toContain("main privacy policy");
    expect(await dataDeletionPage("op", "h", "").text()).not.toContain("main privacy policy");
  });

  it("escapes the Host header", async () => {
    const body = await privacyPage("op", `x"><script>`).text();
    expect(body).not.toContain("<script>");
    expect(body).toContain("x&quot;&gt;&lt;script&gt;");
  });
});
