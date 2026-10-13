import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { test } from "node:test"

// Only run under a real OS namespace / network / IPC sandbox with a disposable
// Chromium context. This suite deliberately reads and writes the SANDBOX's
// clipboard and MUST NOT run on the user's Windows profile/desktop.
const { chromium } = createRequire(new URL("../../../../desktop/package.json", import.meta.url))("@playwright/test")
const enabled = process.env.CODEMCP_OFFLINE_BROWSER_SANDBOX === "1"
const origin = "https://chatgpt.com"
const url = origin + "/codemcp-isolated-clipboard-fixture"
const sentinel = "CODEMCP-ISOLATED-CLIPBOARD-SENTINEL"
const copyPayload = "CODEMCP-SYNTHETIC-COPY-PAYLOAD"

async function denyWrite(browser) {
  const cdp = await browser.newBrowserCDPSession()
  const contexts = await cdp.send("Target.getBrowserContexts")
  assert.equal(contexts.browserContextIds.length, 1)
  await cdp.send("Browser.setPermission", {
    origin,
    browserContextId: contexts.browserContextIds[0],
    permission: { name: "clipboard-write" },
    setting: "denied",
  })
}

async function setup({ guardLegacy = false } = {}) {
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-background-networking", "--disable-dev-shm-usage"],
    timeout: 15000,
  })
  try {
    const context = await browser.newContext({ serviceWorkers: "block" })
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin })
    await context.route("**/*", (route) => {
      if (route.request().url() !== url) return route.abort()
      return route.fulfill({
        status: 200,
        contentType: "text/html",
        body: `<!doctype html><html><body>
<textarea id="text">CODEMCP-SYNTHETIC-COPY-PAYLOAD</textarea>
<button id="legacy">Legacy Copy</button>
<script>
  window.copyEvents = 0;
  window.copyHandlerReturn = null;
  document.addEventListener('copy', () => window.copyEvents++, true);
  document.querySelector('#legacy').addEventListener('click', () => {
    const node = document.querySelector('#text');
    node.focus(); node.select();
    window.copyHandlerReturn = document.execCommand('copy');
  });
</script>
</body></html>`,
      })
    })
    const page = await context.newPage()
    if (guardLegacy) {
      const cdp = await context.newCDPSession(page)
      await cdp.send("Page.enable")
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const original = document.execCommand.bind(document);
          document.execCommand = function (command, ...args) {
            if (String(command).toLowerCase() === 'copy') {
              window.__offlineLegacyBlocked = true;
              return false;
            }
            return original(command, ...args);
          };
          document.addEventListener('copy', (event) => event.preventDefault(), true);
        })();`,
      })
    }
    await page.goto(url, { waitUntil: "domcontentloaded" })
    // The only clipboard touched here belongs to Chromium in an OS-isolated
    // bubblewrap process. The host clipboard is never opened from this suite.
    await page.evaluate((value) => navigator.clipboard.writeText(value), sentinel)
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), sentinel)
    await denyWrite(browser)
    assert.equal(await page.evaluate(async () => (
      await navigator.permissions.query({ name: "clipboard-write" })
    ).state), "denied")
    return { browser, context, page }
  } catch (error) {
    await browser.close()
    throw error
  }
}

test("native clipboard remains sentinel when legacy copy is blocked before page scripts", {
  skip: !enabled,
}, async () => {
  const { browser, context, page } = await setup({ guardLegacy: true })
  try {
    await page.locator("#legacy").click()
    assert.equal(await page.evaluate(() => window.__offlineLegacyBlocked), true)
    assert.equal(await page.evaluate(() => window.copyHandlerReturn), false)
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), sentinel)
    const writeError = await page.evaluate(async () => {
      try {
        await navigator.clipboard.writeText("ATTEMPTED-NATIVE-BYPASS")
        return "allowed"
      } catch (error) {
        return error.name
      }
    })
    assert.equal(writeError, "NotAllowedError")
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), sentinel)
  } finally {
    await context.close()
    await browser.close()
  }
})

test("permission denial alone is insufficient for legacy copy in isolated Chromium", {
  skip: !enabled,
}, async () => {
  const { browser, context, page } = await setup()
  try {
    await page.locator("#legacy").click()
    const result = await page.evaluate(async () => ({
      returnValue: window.copyHandlerReturn,
      copyEvents: window.copyEvents,
      clipboardValue: await navigator.clipboard.readText(),
    }))
    assert.equal(result.copyEvents >= 1, true)
    assert.equal(typeof result.returnValue, "boolean")
    // Depending on the platform, native execCommand can bypass the
    // Clipboard API permission. Observe it in the isolated backend; do not
    // assume that "denied" is a sufficient protection on Windows.
    assert.equal(result.clipboardValue, copyPayload)
  } finally {
    await context.close()
    await browser.close()
  }
})

test("document-start interceptor covers same-origin iframe copy in isolated Chromium", {
  skip: !enabled,
}, async () => {
  const { browser, context, page } = await setup({ guardLegacy: true })
  try {
    await page.evaluate(() => {
      const iframe = document.createElement("iframe")
      iframe.id = "copy-frame"
      iframe.srcdoc = `<!doctype html><html><body>
        <textarea id="payload">CODEMCP-FRAME-COPY-PAYLOAD</textarea>
        <button id="frame-copy">Frame Copy</button>
        <script>
          document.getElementById("frame-copy").addEventListener("click", () => {
            const input = document.getElementById("payload")
            input.focus(); input.select()
            document.execCommand("copy")
          })
        </script></body></html>`
      document.body.appendChild(iframe)
    })
    await page.frameLocator("#copy-frame").locator("#frame-copy").click()
    const prevented = await page.frameLocator("#copy-frame").locator("body").evaluate(
      () => window.__offlineLegacyBlocked === true,
    )
    assert.equal(prevented, true)
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), sentinel)
  } finally {
    await context.close()
    await browser.close()
  }
})

test("capturing copy listener blocks native prototype bypass of document hook", {
  skip: !enabled,
}, async () => {
  const { browser, context, page } = await setup({ guardLegacy: true })
  try {
    await page.evaluate(() => {
      const button = document.createElement("button")
      button.id = "prototype-bypass"
      button.textContent = "Native prototype Copy"
      button.addEventListener("click", () => {
        const textarea = document.querySelector("#text")
        textarea.focus(); textarea.select()
        window.__prototypeResult = Document.prototype.execCommand.call(document, "copy")
      })
      document.body.appendChild(button)
    })
    await page.locator("#prototype-bypass").click()
    const result = await page.evaluate(async () => ({
      prototypeResult: window.__prototypeResult,
      text: await navigator.clipboard.readText(),
    }))
    assert.equal(result.prototypeResult, true)
    assert.equal(result.text, sentinel)
  } finally {
    await context.close()
    await browser.close()
  }
})
