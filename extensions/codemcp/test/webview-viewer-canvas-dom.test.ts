// @vitest-environment happy-dom
// The picture of the live view: what a paste, a side button and a click with a key held send to the host.
import { cleanup, find, mount, posted, settle } from "./support/dom";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { FrameCanvas } = await import("../src/webview/viewer/FrameCanvas");

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 300, height: 150 } as DOMRect);
  HTMLCanvasElement.prototype.setPointerCapture = () => undefined;
});
afterEach(async () => { vi.restoreAllMocks(); await cleanup(); });

const inputs = () => posted.map((m) => (m as { input: unknown }).input);
const pointer = (type: string, init: PointerEventInit) => settle(() => { find("canvas").dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, clientX: 10, clientY: 20, ...init })); });

it("sends the whole of a long paste", async () => {
  await mount(createElement(FrameCanvas, { controlling: true }));
  const text = "x".repeat(1000);
  await settle(() => {
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { getData: () => text } });
    find("canvas").dispatchEvent(paste);
  });
  expect(inputs()).toEqual([{ type: "text", text }]);
});

it("says which modifier keys a click was made with", async () => {
  await mount(createElement(FrameCanvas, { controlling: true }));
  await pointer("pointerdown", { button: 0, buttons: 1, ctrlKey: true, shiftKey: true });
  await pointer("pointerup", { button: 0, buttons: 0 });
  expect(inputs()).toEqual([
    { type: "down", x: 10, y: 20, button: 0, modifiers: 6 },
    { type: "up", x: 10, y: 20, button: 0 },
  ]);
});

it("does not turn a side button into a click", async () => {
  await mount(createElement(FrameCanvas, { controlling: true }));
  await pointer("pointerdown", { button: 3, buttons: 8 });
  await pointer("pointerup", { button: 3, buttons: 0 });
  expect(inputs()).toEqual([]);
});
