import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, encodeEnvelope, makeRequest, parseEnvelope } from "@codemcp/protocol";
import { WorkspaceHost } from "../src/host.js";
import type { NativeApi } from "../src/native.js";

const ID = { componentVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION };
const FACTS = { remoteName: null, platform: "win32", arch: "x64", isTrusted: () => false, workspaceFolderCount: () => 0 };

describe("WorkspaceHost", () => {
  it("serves status in an untrusted workspace with zero folders and says so", () => {
    const host = new WorkspaceHost({ identity: ID, native: { state: { state: "unavailable", reason: "r" } }, facts: FACTS, now: () => 0 });
    host.handle(encodeEnvelope(makeRequest("h", "hello", {}, { windowInstanceId: "w" })));
    const r = parseEnvelope(host.handle(encodeEnvelope(makeRequest("s", "status", {}, { windowInstanceId: "w" }))).frame);
    expect(r.payload).toMatchObject({ trusted: false, workspaceFolders: 0, native: { state: "unavailable" } });
  });

  it("maps structured native validation errors back to typed protocol errors", () => {
    const native: NativeApi = {
      nativeInfo: () => ({ version: "0.1.0", protocolVersion: 1, target: "t" }),
      validateEnvelope: () => { throw new Error('{"code":"PayloadTooLarge","message":"frame exceeds the size limit"}'); },
      echoAsync: async (v) => v,
    };
    const host = new WorkspaceHost({ identity: ID, native: { state: { state: "loaded", version: "0.1.0" }, api: native }, facts: FACTS, now: () => 0 });
    expect(parseEnvelope(host.handle("anything").frame).error).toMatchObject({ code: "PayloadTooLarge" });
  });

  it("treats an unstructured native failure as Internal without leaking its message", () => {
    const native: NativeApi = {
      nativeInfo: () => ({ version: "0.1.0", protocolVersion: 1, target: "t" }),
      validateEnvelope: () => { throw new Error("C:\\Users\\someone\\secret.txt exploded"); },
      echoAsync: async (v) => v,
    };
    const host = new WorkspaceHost({ identity: ID, native: { state: { state: "loaded" }, api: native }, facts: FACTS, now: () => 0 });
    const e = parseEnvelope(host.handle("x").frame).error;
    expect(e?.code).toBe("Internal");
    expect(e?.message).not.toMatch(/someone|secret/);
  });

  it("unbind refuses later requests until a new hello", () => {
    const host = new WorkspaceHost({ identity: ID, native: { state: { state: "loaded" } }, facts: FACTS, now: () => 0 });
    host.handle(encodeEnvelope(makeRequest("h", "hello", {}, { windowInstanceId: "w" })));
    host.unbind();
    const r = parseEnvelope(host.handle(encodeEnvelope(makeRequest("p", "ping", {}, { windowInstanceId: "w" }))).frame);
    expect(r.error?.code).toBe("InvalidRequest");
  });
});
