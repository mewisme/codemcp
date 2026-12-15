// Live VS Code UI regression: Attention and Workspace actions fit their cards at
// wide and narrow Webview widths. Run after bundling the extension/webview.
// This uses the existing isolated visual-test profile and never touches users' data.
import assert from "node:assert/strict";
import { agents } from "./fixtures.mjs";
import { join } from "node:path";
import {
  launch, close, openActivity, runCommand, waitFor, sleep, root,
  vscodeExePath, setWebviewSize, clearWebviewSize, setFixture, withCC,
} from "./harness.mjs";

const widths = [1280, 900, 700, 640, 375];
const ed = await launch({
  vscodeExe: vscodeExePath(process.env.CODEMCP_TEST_VSCODE ?? "1.150.0"),
  extensionDevelopmentPath: join(root, "extensions/codemcp"),
  width: 1600, height: 980,
});
try {
  await sleep(5000);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Activate Here");
  await waitFor(ed, `/Active in this window|Đang hoạt động trong cửa sổ này/.test(document.querySelector(".part.sidebar")?.innerText ?? "")`, 25000, "workspace activation");
  await runCommand(ed, "CodeMCP: Open Control Center");
  await sleep(1000);
  for (const cardId of ["workspace", "tasks-need-you"]) {
    if (cardId === "tasks-need-you") await setFixture(ed, { agents });
    for (const width of widths) {
    await setWebviewSize(ed, width, 900);
    const info = await withCC(ed, (p) => p.eval(`(() => {
      const card = document.querySelector('main [data-id=${JSON.stringify(cardId)}]');
      if (!card) return { error: "Action card missing" };
      const actions = card.querySelector(".cc-action-card-actions");
      const group = card.querySelector(".cc-action-group");
      const buttons = [...card.querySelectorAll('.cc-action-card-actions [data-slot="button"]')];
      if (!actions || !group || !buttons.length) return { error: "Workspace actions missing" };
      const box = (node) => {
        const r = node.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width };
      };
      return {
        card: box(card),
        actions: box(actions),
        buttons: buttons.map((b) => ({
          ...box(b),
          label: b.innerText.trim(),
          textOverflow: [...b.querySelectorAll("span")]
            .some((span) => span.scrollWidth > span.clientWidth + 1),
        })),
        containment: getComputedStyle(group).containerType,
        cardContainer: getComputedStyle(card).containerName,
        cardContainerType: getComputedStyle(card).containerType,
        cardLayout: getComputedStyle(card).display,
        actionDirection: getComputedStyle(group).flexDirection,
        cardScrollWidth: card.scrollWidth,
        cardClientWidth: card.clientWidth,
      };
    })()`));
    process.stdout.write(`layout ${width}: ${JSON.stringify(info)}\\n`);
    assert.equal(info.error, undefined, `width ${width}: ${info.error}`);
    assert.equal(info.containment, "normal", `width ${width}: ActionGroup must have intrinsic width`);
    assert.ok(info.buttons.length >= 1, `${cardId} width ${width}: missing actions`);
    for (const b of info.buttons) {
      assert.ok(b.left >= info.card.left + 2, `width ${width}: ${b.label} left of card`);
      assert.ok(b.right <= info.card.right - 2, `width ${width}: ${b.label} right of card`);
      assert.equal(b.textOverflow, false, `width ${width}: ${b.label} is truncated`);
    }
    assert.ok(info.cardScrollWidth <= info.cardClientWidth + 1, `width ${width}: card scroll overflow`);
    if (info.card.width > 700 && info.buttons.length > 1) {
      assert.ok(Math.abs(info.buttons[0].top - info.buttons[1].top) < 3, `width ${width}: actions should be horizontal`);
    } else if (info.card.width <= 700) {
      if (info.buttons.length > 1) assert.ok(info.buttons[1].top >= info.buttons[0].bottom + 4, `width ${width}: each action must have its own row`);
      for (const b of info.buttons) {
        assert.ok(b.width >= info.actions.width - 2, `width ${width}: narrow action should fill card`);
      }
    }
    process.stdout.write(`${cardId} actions fit ${width}px (card ${Math.round(info.card.width)}px): ${info.buttons.map((b) => b.label).join(", ")}\\n`);
    }
  }
} finally {
  await clearWebviewSize(ed).catch(() => undefined);
  await close(ed);
}