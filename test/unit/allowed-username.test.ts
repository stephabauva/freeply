import { describe, expect, it } from "vitest";
import { isAllowedUsername } from "../../src/allowed";

const LIST = "thehighzonelab,thehighzonelab.fr,thehighzonelab.br";

describe("isAllowedUsername", () => {
  it("allows listed usernames", () => {
    for (const u of ["thehighzonelab", "thehighzonelab.fr", "thehighzonelab.br"]) {
      expect(isAllowedUsername(u, LIST)).toBe(true);
    }
  });

  it("normalises case, a leading @ and whitespace on both sides", () => {
    expect(isAllowedUsername("  @TheHighZoneLab.FR ", LIST)).toBe(true);
    expect(isAllowedUsername("thehighzonelab", " @TheHighZoneLab , ,other ")).toBe(true);
  });

  it("refuses look-alikes", () => {
    for (const u of ["thehighzonelab.fr.evil", "xthehighzonelab", "thehighzonelab_", "thehighzone", "@@thehighzonelab"]) {
      expect(isAllowedUsername(u, LIST)).toBe(false);
    }
  });

  it("refuses everything for an empty or missing list", () => {
    expect(isAllowedUsername("thehighzonelab", "")).toBe(false);
    expect(isAllowedUsername("thehighzonelab", " , ,")).toBe(false);
    expect(isAllowedUsername("thehighzonelab", undefined)).toBe(false);
  });

  it("refuses an empty username", () => {
    for (const u of ["", "  ", "@", undefined, null]) {
      expect(isAllowedUsername(u, LIST)).toBe(false);
      expect(isAllowedUsername(u, "")).toBe(false);
    }
  });
});
