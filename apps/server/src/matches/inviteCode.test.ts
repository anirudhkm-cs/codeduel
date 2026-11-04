import { describe, expect, it } from "vitest";
import { generateInviteCode, INVITE_CODE_ALPHABET, INVITE_CODE_LENGTH } from "./inviteCode.js";

describe("generateInviteCode", () => {
  it("makes codes of the right length from the unambiguous alphabet", () => {
    const pattern = new RegExp(`^[${INVITE_CODE_ALPHABET}]{${INVITE_CODE_LENGTH}}$`);
    for (let i = 0; i < 500; i++) {
      expect(generateInviteCode()).toMatch(pattern);
    }
  });

  it("never uses lookalike characters", () => {
    expect(INVITE_CODE_ALPHABET).not.toMatch(/[01OIL]/);
  });
});
