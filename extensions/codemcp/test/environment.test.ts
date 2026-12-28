import { expect, it } from "vitest";
import { environmentId, environmentName } from "../src/ui/environment.js";

const file = { scheme: "file", authority: "", path: "/home/me/app" };
const remote = { scheme: "vscode-remote", authority: "wsl+Debian", path: "/home/me/app" };

it("names the remote side for folders that look local there, without changing the identity's part", () => {
  expect([environmentId([file]), environmentName([file], "wsl")]).toEqual(["local", "wsl"]);
  expect([environmentId([remote]), environmentName([remote], "wsl")]).toEqual(["wsl+Debian", "wsl+Debian"]);
  expect([environmentId([]), environmentName([file], undefined)]).toEqual(["local", "local"]);
});
