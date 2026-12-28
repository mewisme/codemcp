// @vitest-environment happy-dom
// The ended and unavailable cards of the live view: what they promise and which way on they offer.
import { cleanup, find, mount, posted, settle } from "./support/dom";
import { createElement } from "react";
import { afterEach, expect, it } from "vitest";
import type { ViewerState } from "../src/ui/browser-viewer.js";

const { ViewerPage } = await import("../src/webview/viewer/ViewerPage");
const { receive } = await import("../src/webview/viewer/viewer-state");

afterEach(async () => { await cleanup(); });

async function show(patch: Partial<ViewerState>): Promise<string> {
  receive({ type: "state", state: { phase: "ended", sessionId: "br-1", mode: "headless", tabs: [], tab: "t1", controlling: false, notice: undefined, reason: "tab_closed", remaining: undefined, ...patch } });
  await mount(createElement(ViewerPage));
  return document.body.textContent ?? "";
}
const press = async (label: string): Promise<unknown> => {
  const button = [...document.querySelectorAll("button")].find((b) => b.textContent === label);
  await settle(() => { button?.click(); });
  return posted.at(-1);
};

it("offers to reconnect when a tab is verified to be left", async () => {
  const text = await show({ remaining: 1 });
  expect(find("h1").textContent).toBe("The browser tab was closed");
  expect(text).toContain("still has one tab open");
  expect(await press("Try again")).toEqual({ type: "retry" });
});
it("offers the Browser page instead of retrying once no session is left", async () => {
  for (const patch of [{ remaining: 0 }, { phase: "unavailable" as const, reason: undefined, remaining: 0 }]) {
    const text = await show(patch);
    expect(text).toContain("No browser session is left to watch");
    expect(text).not.toContain("Try again");
    expect(await press("Open Browser")).toEqual({ type: "browser" });
    await cleanup();
  }
});
it("retries an unavailable view without promising a tab", async () => {
  const text = await show({ phase: "unavailable", reason: undefined, notice: "unavailable_here" });
  expect(text).not.toContain("still has");
  expect(await press("Try again")).toEqual({ type: "retry" });
});
