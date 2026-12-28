// What the viewer page sends for presses and releases in the picture.
import { describe, expect, it } from "vitest";
import { HeldInput } from "../src/webview/viewer/held-input.js";

describe("what the person holds down in the picture", () => {
  const p = { x: 3, y: 4 };
  const shift = { key: "Shift", code: "ShiftLeft", keyCode: 16 };
  it("releases the button at the last point when the pointer is cancelled", () => {
    const h = new HeldInput();
    expect(h.pointer(p, 1)).toEqual([{ type: "down", ...p, button: 0 }]);
    expect(h.move({ x: 9, y: 9 }, 1)).toEqual([{ type: "move", x: 9, y: 9 }]);
    expect(h.cancelPointer()).toEqual([{ type: "up", x: 9, y: 9, button: 0 }]);
    expect(h.cancelPointer()).toEqual([]);
  });
  it("gives each of two pressed buttons its own press and release", () => {
    const h = new HeldInput();
    h.pointer(p, 1);
    expect(h.move(p, 3)).toEqual([{ type: "down", ...p, button: 2 }, { type: "move", ...p }]);
    expect(h.move(p, 2)).toEqual([{ type: "up", ...p, button: 0 }, { type: "move", ...p }]);
    expect(h.pointer(p, 0)).toEqual([{ type: "up", ...p, button: 2 }]);
  });
  it("does not press in the page what was pressed outside the picture", () => {
    expect(new HeldInput().move(p, 1)).toEqual([{ type: "move", ...p }]);
  });
  it("releases held keys once when the picture loses the keyboard", () => {
    const h = new HeldInput();
    h.keyDown(shift, undefined);
    expect(h.releaseKeys()).toEqual([{ type: "key", down: false, ...shift }]);
    expect(h.keyUp(shift)).toEqual([]);
  });
});
