import { afterEach, describe, expect, it, vi } from "vitest";
import { anySignal } from "../src/workspace/abort-any.js";

describe("anySignal without the built-in AbortSignal.any (Node 18.15)", () => {
  afterEach(() => vi.unstubAllGlobals());
  const withoutBuiltin = (): void => { vi.stubGlobal("AbortSignal", Object.assign(function () {}, { timeout: AbortSignal.timeout.bind(AbortSignal) })); };

  it("aborts with the reason of the first input that aborts, and ignores later ones", () => {
    const a = new AbortController();
    const b = new AbortController();
    const out = (() => { withoutBuiltin(); return anySignal([a.signal, b.signal]); })();
    expect(out.aborted).toBe(false);
    b.abort(new Error("b first"));
    a.abort(new Error("a later"));
    expect(out.aborted).toBe(true);
    expect((out.reason as Error).message).toBe("b first");
  });
  it("is already aborted when an input already was", () => {
    const a = new AbortController();
    a.abort("gone");
    withoutBuiltin();
    const out = anySignal([new AbortController().signal, a.signal]);
    expect(out.aborted).toBe(true);
    expect(out.reason).toBe("gone");
  });
  it("uses the built-in when it exists", () => {
    const a = new AbortController();
    const out = anySignal([a.signal]);
    a.abort("x");
    expect(out.aborted).toBe(true);
  });
});
