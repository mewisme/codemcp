import { describe, expect, it } from "vitest";
import { maskSecrets, safeEnv, secretValues } from "../src/workspace/redact.js";

describe("safeEnv", () => {
  it("passes only allow-listed variables and drops credentials", () => {
    const e = safeEnv({ PATH: "/bin", Path: "C:\\x", HOME: "/h", LC_ALL: "C", OPENAI_API_KEY: "sk-secret", AWS_SECRET_ACCESS_KEY: "x", GITHUB_TOKEN: "y", CODEMCP_STATE_DIR: "/s", NODE_OPTIONS: "--inspect" });
    expect(Object.keys(e).sort()).toEqual(["HOME", "LC_ALL", "PATH", "Path"]);
  });
});

describe("maskSecrets", () => {
  it("masks values of secret-looking variables wherever they appear", () => {
    const secrets = secretValues({ MY_API_TOKEN: "hunter2hunter2", PLAIN: "visible-value", SHORT_KEY: "abc" });
    expect(secrets).toEqual(["hunter2hunter2"]);
    expect(maskSecrets("token=hunter2hunter2; again hunter2hunter2", secrets)).toBe("token=***; again ***");
  });

  it("masks well-known token shapes even when they are not in the environment", () => {
    const text = [
      "key sk-abcdefghijklmnopqrstuvwx",
      "gh ghp_abcdefghijklmnopqrstuvwxyz0123",
      "aws AKIAABCDEFGHIJKLMNOP",
      "Authorization: Bearer abcdefghijklmnopqrstuv",
      "jwt eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4eHh4eHh4eCJ9.c2lnbmF0dXJlc2lnbmF0dXJl",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const out = maskSecrets(text, []);
    for (const leaked of ["abcdefghijklmnopqrstuvwx", "ghp_abc", "AKIAABCDEFGHIJKLMNOP", "abcdefghijklmnopqrstuv", "eyJhbGci", "MIIEow"]) expect(out).not.toContain(leaked);
    expect(out).toContain("Bearer ***");
  });

  it("leaves ordinary output alone", () => {
    expect(maskSecrets("hello world 12345 build ok", [])).toBe("hello world 12345 build ok");
  });
});
