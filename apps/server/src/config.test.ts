import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

/** Everything production requires, so each test can break one thing. */
const production = {
  NODE_ENV: "production",
  EXECUTOR: "judge0",
  GITHUB_CLIENT_ID: "id",
  GITHUB_CLIENT_SECRET: "secret",
  GITHUB_CALLBACK_URL: "https://203-0-113-7.sslip.io/api/auth/github/callback",
  TRUST_PROXY: "1",
};

describe("loadConfig", () => {
  it("accepts a complete production config", () => {
    expect(loadConfig(production)).toMatchObject({ EXECUTOR: "judge0", TRUST_PROXY: 1 });
  });

  it("treats an empty KEY= as unset", () => {
    const config = loadConfig({ CORS_ORIGIN: "", WEB_DIST: "", GITHUB_CLIENT_ID: "", JUDGE0_AUTH_TOKEN: "" });
    expect(config.CORS_ORIGIN).toBeUndefined();
    expect(config.WEB_DIST).toBeUndefined();
    expect(config.GITHUB_CLIENT_ID).toBeUndefined();
    expect(config.JUDGE0_AUTH_TOKEN).toBeUndefined();
  });

  it("refuses the unsandboxed local executor in production", () => {
    expect(() => loadConfig({ ...production, EXECUTOR: "local" })).toThrow("EXECUTOR=local");
  });

  it("requires GitHub credentials in production", () => {
    expect(() => loadConfig({ ...production, GITHUB_CLIENT_SECRET: "" })).toThrow("GITHUB_CLIENT_SECRET");
  });

  it("requires an https callback in production", () => {
    const callback = "http://203-0-113-7.sslip.io/api/auth/github/callback";
    expect(() => loadConfig({ ...production, GITHUB_CALLBACK_URL: callback })).toThrow("https");
  });

  it("requires TRUST_PROXY in production", () => {
    expect(() => loadConfig({ ...production, TRUST_PROXY: "0" })).toThrow("TRUST_PROXY");
  });
});
