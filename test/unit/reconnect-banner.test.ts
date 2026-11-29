import { describe, expect, it } from "vitest";
import { isMessagingAccessOff, reconnectBanner } from "../../src/dashboard";

const META_REASON =
  "OAuthException 200: (#200) The account owner has disabled access to Instagram Direct Messaging Outside of Instagram App.";

describe("reconnectBanner", () => {
  it("explains the Instagram toggle when messaging access is off", () => {
    const html = reconnectBanner("shop", META_REASON);
    expect(html).toContain("@shop can't send DMs.");
    expect(html).toContain("Connected tools");
    expect(html).not.toContain("token refresh");
    expect(html).not.toContain("Reconnect</a>");
    expect(html).toContain('<a href="/?tab=settings#add-account">Settings → Add account</a>');
  });

  it("matches the messaging-access reason case-insensitively", () => {
    expect(isMessagingAccessOff(META_REASON.toUpperCase())).toBe(true);
    expect(isMessagingAccessOff("OAuthException 190: token expired")).toBe(false);
  });

  it("uses neutral needs-reconnecting wording with the reason for other failures", () => {
    const html = reconnectBanner("shop", "OAuthException 190: token expired");
    expect(html).toContain("@shop needs reconnecting.");
    expect(html).toContain("Meta refused this account's access: OAuthException 190: token expired.");
    expect(html).toContain('<a href="/?tab=settings#add-account">Reconnect</a>');
    expect(html).not.toContain("Automatic token refresh failed");
  });

  it("escapes HTML in the reason and username", () => {
    const html = reconnectBanner("<i>x</i>", "<script>alert(1)</script>");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<i>x</i>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("handles a null reason", () => {
    const html = reconnectBanner("shop", null);
    expect(html).toContain("@shop needs reconnecting.");
    expect(html).toContain("Meta refused this account's access.");
    expect(html).not.toContain("null");
  });
});
