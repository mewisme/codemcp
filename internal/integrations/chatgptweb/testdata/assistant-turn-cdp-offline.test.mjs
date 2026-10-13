import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

// Offline only: tests must run within an OS-enforced network/IPC sandbox.
const { chromium } = createRequire(new URL("../../../../desktop/package.json", import.meta.url))("@playwright/test")
const domExpression = readFileSync(fileURLToPath(new URL("./assistant-turn-dom-probe.js", import.meta.url)), "utf8")
const captureExpression = readFileSync(fileURLToPath(new URL("./assistant-turn-capture-or-fallback.js", import.meta.url)), "utf8")
const isSandbox = process.env.CODEMCP_OFFLINE_BROWSER_SANDBOX === "1"
const markdown = "# Final assistant reply\n\n**bold** and _italic_\n\n| Key | Value |\n| --- | --- |\n| probe | 42 |"

async function launch() {
  return chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking"],
    timeout: 15000,
  })
}
async function blockNativeClipboard(browser) {
  const cdp = await browser.newBrowserCDPSession()
  const { browserContextIds } = await cdp.send("Target.getBrowserContexts")
  assert.equal(browserContextIds.length, 1)
  await cdp.send("Browser.setPermission", {
    browserContextId: browserContextIds[0],
    origin: "https://chatgpt.com",
    permission: { name: "clipboard-write" },
    setting: "denied",
  })
}
async function evaluate(cdp, expression) {
  const output = await cdp.send("Runtime.evaluate", {
    expression, awaitPromise: true, returnByValue: true,
  })
  if (output.exceptionDetails) throw new Error("offline CDP expression failed")
  return output.result.value
}
const interceptAtDocumentStart = `(() => {
  window.__codemcpOfflineTurnCopyFixture = true;
  window.__codemcpOfflineExpectedTurnKey = "final-assistant";
  const captured = [];
  Object.defineProperty(window, "__offlineCapturedMarkdown", {
    configurable: false, value: captured
  });
  const clipboard = navigator.clipboard;
  if (!clipboard) return;
  const proto = Object.getPrototypeOf(clipboard);
  const writer = async (value) => { captured.push(value); };
  const itemsWriter = async (items) => {
    if (items.length !== 1 || !items[0].types.includes("text/plain")) return;
    captured.push(await (await items[0].getType("text/plain")).text());
  };
  Object.defineProperty(proto, "writeText", { configurable: true, value: writer });
  Object.defineProperty(proto, "write", { configurable: true, value: itemsWriter });
  window.__offlineCopyWriter = writer;
  window.__offlineCopyItems = itemsWriter;
  const denyLegacy = (name) => String(name).toLowerCase() !== "copy";
  document.execCommand = denyLegacy;
  window.__offlineExecCommand = denyLegacy;
  document.addEventListener("copy", (event) => event.preventDefault(), true);
})();`

test("CDP captures only completed final assistant action-bar Copy, without WritingBlock", {
  skip: !isSandbox,
}, async () => {
  const browser = await launch()
  try {
    const context = await browser.newContext({ serviceWorkers: "block" })
    await blockNativeClipboard(browser)
    await context.route("**/*", (route) => {
      if (route.request().url() !== "https://chatgpt.com/codemcp-final-turn-fixture") return route.abort()
      return route.fulfill({
        status: 200, contentType: "text/html; charset=utf-8",
        body: `<!doctype html><html><body>
<section data-turn-key="older-assistant"><div data-conversation-role="assistant"></div>
  <article>Old reply</article><div class="turn-action-controls">
    <button aria-label="Copy" onclick="window.oldClicks=(window.oldClicks||0)+1">Old Copy</button>
  </div></section>
<section data-turn-key="user-turn"><div data-conversation-role="user"></div></section>
<section data-turn-key="final-assistant"><div data-conversation-role="assistant"></div>
  <article data-markdown-text-style="assistant-message">Final assistant reply</article>
  <pre><button aria-label="Copy">Code Copy</button></pre>
  <div class="turn-action-controls"><button aria-label="Copy">Final reply Copy</button></div>
</section>
<script>
const cachedWriter = navigator.clipboard.writeText.bind(navigator.clipboard);
document.querySelector('[data-turn-key="final-assistant"] .turn-action-controls button')
  .addEventListener('click', () => {
    setTimeout(() => void cachedWriter(${JSON.stringify(markdown)}), 90);
  });
</script></body></html>`,
      })
    })
    const page = await context.newPage()
    const cdp = await context.newCDPSession(page)
    await cdp.send("Page.enable")
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: interceptAtDocumentStart,
    })
    await page.goto("https://chatgpt.com/codemcp-final-turn-fixture", { waitUntil: "domcontentloaded" })
    assert.equal(await page.evaluate(async () => (
      await navigator.permissions.query({ name: "clipboard-write" })
    ).state), "denied")
    const structure = await evaluate(cdp, domExpression)
    assert.equal(structure.status, "observed")
    assert.equal(structure.assistantTurnCount, 2)
    assert.equal(structure.wrapperCount, 3)
    assert.equal(structure.latestBottomCopyCount, 1)
    assert.equal(structure.previousAssistantCopyCount, 1)
    assert.equal(structure.nonTurnCopyCount, 1)
    assert.equal(structure.generationProven, false)

    const beforeProof = await evaluate(cdp, captureExpression)
    assert.equal(beforeProof.reason, "final_turn_not_proven")
    assert.equal(beforeProof.format, "plaintext")
    assert.deepEqual(await page.evaluate(() => window.__offlineCapturedMarkdown), [])

    await page.evaluate(() => { window.__codemcpOfflineFinalTurnProven = true })
    const actual = await evaluate(cdp, captureExpression)
    assert.equal(actual.format, "markdown")
    assert.equal(actual.text, markdown)
    assert.deepEqual(await page.evaluate(() => window.__offlineCapturedMarkdown), [markdown])
    assert.equal(await page.evaluate(() => window.oldClicks || 0), 0)
    await context.close()
  } finally {
    await browser.close()
  }
})

test("CDP fallback does not click if interceptor is missing, the turn changed or Copy is ambiguous", {
  skip: !isSandbox,
}, async () => {
  const browser = await launch()
  try {
    const context = await browser.newContext({ serviceWorkers: "block" })
    await blockNativeClipboard(browser)
    await context.addInitScript(() => {
      window.__codemcpOfflineTurnCopyFixture = true
      window.__codemcpOfflineFinalTurnProven = true
      window.__codemcpOfflineExpectedTurnKey = "final-assistant"
      window.__fixtureClicks = 0
    })
    await context.route("**/*", (route) => {
      if (route.request().url() !== "https://chatgpt.com/codemcp-turn-fallback-fixture") return route.abort()
      return route.fulfill({
        status: 200, contentType: "text/html",
        body: `<!doctype html><html><body>
<section data-turn-key="final-assistant"><div data-conversation-role="assistant"></div>
  <article data-markdown-text-style="assistant-message">Plain text answer</article>
  <div class="turn-action-controls"><button aria-label="Copy" onclick="window.__fixtureClicks++">Copy</button></div>
</section></body></html>`,
      })
    })
    const page = await context.newPage()
    await page.goto("https://chatgpt.com/codemcp-turn-fallback-fixture")
    const cdp = await context.newCDPSession(page)
    const getResult = () => evaluate(cdp, captureExpression)

    const noGuard = await getResult()
    assert.equal(noGuard.reason, "interceptor_not_ready")
    assert.equal(noGuard.text, "Plain text answer")
    assert.equal(await page.evaluate(() => window.__fixtureClicks), 0)

    await page.evaluate(() => {
      const second = document.querySelector('[data-turn-key="final-assistant"]').cloneNode(true)
      second.id = "duplicate"
      document.body.appendChild(second)
    })
    const duplicate = await getResult()
    assert.equal(duplicate.reason, "latest_assistant_turn_not_bound")
    assert.equal(await page.evaluate(() => window.__fixtureClicks), 0)

    await page.evaluate(() => {
      document.querySelector("#duplicate").remove()
      document.querySelector('.turn-action-controls button').remove()
    })
    const missing = await getResult()
    assert.equal(missing.reason, "ambiguous_or_disabled_turn_copy")
    assert.equal(await page.evaluate(() => window.__fixtureClicks), 0)
    await context.close()
  } finally {
    await browser.close()
  }
})

test("clipboard-write CDP permission affects two same-origin tabs in one context", {
  skip: !isSandbox,
}, async () => {
  const browser = await launch()
  try {
    const context = await browser.newContext({ serviceWorkers: "block" })
    await context.route("**/*", (route) => route.request().url().startsWith(
      "https://chatgpt.com/codemcp-multitab-fixture"
    ) ? route.fulfill({
      status: 200, contentType: "text/html",
      body: "<!doctype html><html><body>Offline permission test</body></html>",
    }) : route.abort())
    const tabs = await Promise.all([context.newPage(), context.newPage()])
    await Promise.all(tabs.map((page, i) =>
      page.goto("https://chatgpt.com/codemcp-multitab-fixture-" + i)
    ))
    await blockNativeClipboard(browser)
    const states = await Promise.all(tabs.map((page) =>
      page.evaluate(async () =>
        (await navigator.permissions.query({ name: "clipboard-write" })).state
      )
    ))
    assert.deepEqual(states, ["denied", "denied"])
    await context.close()
  } finally {
    await browser.close()
  }
})
