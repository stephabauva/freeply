import { describe, expect, it } from "vitest";
import { pickPublicReply } from "../../src/db";

describe("pickPublicReply", () => {
  it("returns a single line as is", () => {
    expect(pickPublicReply("Sent! Check your DMs")).toBe("Sent! Check your DMs");
  });

  it("picks among several lines using the random source", () => {
    const text = "one\ntwo\nthree";
    expect(pickPublicReply(text, () => 0)).toBe("one");
    expect(pickPublicReply(text, () => 0.5)).toBe("two");
    expect(pickPublicReply(text, () => 0.99)).toBe("three");
    expect(pickPublicReply(text, () => 1)).toBe("three");
  });

  it("ignores blank lines, whitespace and CRLF", () => {
    expect(pickPublicReply("\n  one \r\n\r\n\ntwo\n", () => 0.99)).toBe("two");
    expect(pickPublicReply("\n  one \r\n\r\n\ntwo\n", () => 0)).toBe("one");
  });

  it("returns null for null, empty or blank-only text", () => {
    expect(pickPublicReply(null)).toBeNull();
    expect(pickPublicReply("")).toBeNull();
    expect(pickPublicReply(" \n \n")).toBeNull();
  });
});
