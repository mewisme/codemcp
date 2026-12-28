// Closing the window: VS Code may end the extension host as soon as `deactivate` resolves.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExtensionContext } from "vscode";
import { activate, deactivate } from "../src/extension.js";
import type * as assets from "../src/workspace/assets/index.js";
import { WorkspaceHost, type DrainResult } from "../src/workspace/host.js";
import { Uri, state } from "./support/fake-vscode.js";

// Hoisted factories cannot use a static import.
vi.mock("vscode", async () => (await import("./support/fake-vscode.js")).vscode);
vi.mock("../src/ui/activate.js", () => ({ activateUi: () => Promise.resolve(), deactivateUi: () => Promise.resolve() }));
vi.mock("../src/workspace/assets/index.js", async (original) => ({
  ...(await original<typeof assets>()),
  createAssetManager: () => ({ configure: () => undefined, cancel: () => undefined, dispose: () => undefined, ensure: () => Promise.reject(new Error("offline")) }) as unknown as assets.AssetManager,
}));

let dir: string;
let subscriptions: { dispose(): unknown }[];
/** VS Code disposes the subscriptions without waiting for `deactivate`. */
const disposeAll = (): void => {
  for (const s of subscriptions.splice(0)) s.dispose();
};

beforeEach(async () => {
  state.reset();
  dir = mkdtempSync(join(tmpdir(), "cm-deactivate-"));
  subscriptions = [];
  const uri = Uri.parse(pathToFileURL(dir).toString());
  await activate({ extensionUri: uri, globalStorageUri: uri, subscriptions } as unknown as ExtensionContext);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  disposeAll();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

it("waits until the workspace has stopped what it started, and only then closes its stores", async () => {
  let drained: (r: DrainResult) => void = () => undefined;
  const unbind = vi.spyOn(WorkspaceHost.prototype, "unbind").mockReturnValue(new Promise((r) => { drained = r; }));
  const dispose = vi.spyOn(WorkspaceHost.prototype, "dispose");
  let resolved = false;
  const done = deactivate().then(() => { resolved = true; });
  disposeAll();
  await setImmediate();
  expect([resolved, dispose.mock.calls.length]).toEqual([false, 0]);
  drained({ drained: true, blockers: [] });
  await done;
  expect([unbind.mock.calls.length, dispose.mock.calls.length]).toEqual([1, 1]);
});

it("does not wait longer than the time a closing window has", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(WorkspaceHost.prototype, "unbind").mockReturnValue(new Promise(() => undefined));
  let resolved = false;
  const done = deactivate().then(() => { resolved = true; });
  await setImmediate();
  expect(resolved).toBe(false);
  await vi.advanceTimersByTimeAsync(4500);
  await done;
});
