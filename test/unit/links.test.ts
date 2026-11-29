import { describe, expect, it } from "vitest";
import { findDisallowedUrl, isAllowedUrl } from "../../src/links";

const D = "thehighzonelab.com";

describe("isAllowedUrl", () => {
  it.each([
    "https://thehighzonelab.com/race-plan/",
    "https://thehighzonelab.com/fr/race-plan/",
    "https://thehighzonelab.com/pt/race-plan/",
    "https://www.thehighzonelab.com/x",
    "https://TheHighZoneLab.COM/Race-Plan/",
  ])("allows %s", (url) => {
    expect(isAllowedUrl(url, D)).toBe(true);
  });

  it.each([
    "http://thehighzonelab.com/",
    "https://evil.io/",
    "https://thehighzonelab.com.evil.io/",
    "https://evil.io/?thehighzonelab.com",
    "https://thehighzonelab.com@evil.io/",
    "https://user:pw@thehighzonelab.com/",
    "https://sub.thehighzonelab.com/",
    "https://thehighzonelab.com:8443/",
    // Greek omicron in place of the Latin "o" — punycodes to a different host.
    "https://thehighzonelab.cοm/",
    "javascript://x",
    "not a url",
  ])("refuses %s", (url) => {
    expect(isAllowedUrl(url, D)).toBe(false);
  });

  it("normalises the list and refuses everything when it is empty", () => {
    expect(isAllowedUrl("https://a.com/", " WWW.A.com , ,b.org")).toBe(true);
    expect(isAllowedUrl("https://b.org/", " WWW.A.com , ,b.org")).toBe(true);
    expect(isAllowedUrl("https://thehighzonelab.com/", "")).toBe(false);
    expect(isAllowedUrl("https://thehighzonelab.com/", undefined)).toBe(false);
  });
});

describe("findDisallowedUrl", () => {
  it("passes text without URLs and the placeholders", () => {
    expect(findDisallowedUrl(["Here you go: {link}", "Hi {username}!", null, undefined], null, D)).toBeNull();
  });

  it("passes allowed URLs in text, including at the end of a sentence", () => {
    expect(findDisallowedUrl(["Read https://thehighzonelab.com/race-plan/."], null, D)).toBeNull();
    expect(findDisallowedUrl(["Read thehighzonelab.com/pt/race-plan"], null, D)).toBeNull();
    expect(findDisallowedUrl(["Mail contact@thehighzonelab.com"], null, D)).toBeNull();
  });

  it("checks the link target", () => {
    expect(findDisallowedUrl([], "https://thehighzonelab.com/race-plan/", D)).toBeNull();
    expect(findDisallowedUrl([], "https://evil.io/", D)).toBe("https://evil.io/");
  });

  it.each([
    ["Grab it here evil.io/plan thanks", "evil.io/plan"],
    ["see thehighzonelab.com.evil.io", "thehighzonelab.com.evil.io"],
    ["thehighzonelab.com@evil.io", "thehighzonelab.com@evil.io"],
    ["go to http://thehighzonelab.com/ now", "http://thehighzonelab.com/"],
    ["click javascript://x", "javascript://x"],
    ["ftp://thehighzonelab.com/file", "ftp://thehighzonelab.com/file"],
    ["Visit evil.io.", "evil.io"],
    ["write me@evil.io", "me@evil.io"],
    ["evil.io@thehighzonelab.com", "evil.io@thehighzonelab.com"],
  ])("refuses a URL hidden in text: %s", (text, bad) => {
    expect(findDisallowedUrl([text], null, D)).toBe(bad);
  });

  it("scans every text", () => {
    expect(findDisallowedUrl(["fine", "visit evil.io"], null, D)).toBe("evil.io");
  });

  it("with an empty list refuses any URL but allows URL-free text", () => {
    expect(findDisallowedUrl(["hello {link}"], null, "")).toBeNull();
    expect(findDisallowedUrl(["https://thehighzonelab.com/"], null, "")).not.toBeNull();
    expect(findDisallowedUrl([], "https://thehighzonelab.com/", "")).not.toBeNull();
  });
});
