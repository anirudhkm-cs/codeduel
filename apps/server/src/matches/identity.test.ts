import { describe, expect, it } from "vitest";
import { playerIdFor } from "./identity.js";

describe("playerIdFor", () => {
  const token = "a-secret-guest-token-1234";

  it("gives the same id for the same token", () => {
    expect(playerIdFor(token)).toBe(playerIdFor(token));
  });

  it("gives different ids for different tokens", () => {
    expect(playerIdFor(token)).not.toBe(playerIdFor(`${token}5`));
  });

  it("is a short hex id that doesn't contain the token", () => {
    const id = playerIdFor(token);
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(id).not.toContain(token);
  });
});
