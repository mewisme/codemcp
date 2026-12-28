// The kinds of tokens that output masking hides and that memory refuses (crates/memory/tests/memory.rs) are one shared list.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { maskSecrets } from "../src/workspace/redact.js";

const tokens = JSON.parse(readFileSync(new URL("../../../crates/memory/tests/fixtures/tokens.json", import.meta.url), "utf8")) as { name: string; prefix: string; body: string }[];

it.each(tokens)("masks a $name token", ({ prefix, body }) => {
  expect(maskSecrets(`see ${prefix}${body} there`, [])).not.toContain(body);
});
