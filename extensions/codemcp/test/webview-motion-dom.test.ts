// @vitest-environment happy-dom
import { cleanup, mount } from "./support/dom";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";

const given = vi.hoisted(() => [] as unknown[]);
vi.mock("morphicons/react", () => ({ MorphIcon: (p: { reducedMotion: unknown }) => { given.push(p.reducedMotion); return null; } }));
const { MorphChevron } = await import("../src/components/app/morph-chevron");

afterEach(async () => { document.body.classList.remove("vscode-reduce-motion"); await cleanup(); });

it("the chevron of a fold swaps without moving while the editor asks for less motion, else follows the system", async () => {
  const { redraw } = await mount(createElement(MorphChevron, { open: false }));
  expect(given.at(-1)).toBe("user");
  document.body.classList.add("vscode-reduce-motion");
  await redraw(createElement(MorphChevron, { open: true }));
  expect(given.at(-1)).toBe("always");
});
