// Runs at document-start only in the CodeMCP-managed ChatGPT agent tab.
// No native Clipboard API or OS clipboard methods are called by this guard.
(() => {
  const mark = "__codemcpPageCopyGate";
  if (location.origin !== "https://chatgpt.com" || globalThis[mark]) return;
  const state = { ready: false, armed: false, writes: [], pending: [], invalid: false };
  const clipboard = navigator.clipboard;
  if (!clipboard || !Document.prototype.execCommand ||
      typeof clipboard.writeText !== "function" ||
      typeof clipboard.write !== "function") return;

  const record = (value) => {
    if (!state.armed) return;
    if (typeof value !== "string") {
      state.invalid = true;
    } else {
      state.writes.push(value);
    }
  };
  const writeText = (value) => {
    record(value);
    return Promise.resolve();
  };
  const write = (items) => {
    if (state.armed) {
      const pending = (async () => {
        try {
          if (!Array.isArray(items) || items.length !== 1 ||
              typeof items[0]?.getType !== "function") {
            state.invalid = true;
            return;
          }
          const blob = await items[0].getType("text/plain");
          record(await blob.text());
        } catch {
          state.invalid = true;
        }
      })();
      state.pending.push(pending);
    }
    return Promise.resolve();
  };
  const nativeExec = Document.prototype.execCommand;
  const blockedExec = function (command, ...args) {
    if (String(command).toLowerCase() === "copy" ||
        String(command).toLowerCase() === "cut") {
      if (state.armed) state.invalid = true;
      return false;
    }
    return Reflect.apply(nativeExec, this, [command, ...args]);
  };
  const lock = (object, property, value) => {
    Object.defineProperty(object, property, {
      configurable: false,
      writable: false,
      value,
    });
    return object[property] === value;
  };

  try {
    const prototype = Object.getPrototypeOf(clipboard);
    if (!prototype ||
        !lock(prototype, "writeText", writeText) ||
        !lock(prototype, "write", write) ||
        !lock(clipboard, "writeText", writeText) ||
        !lock(clipboard, "write", write) ||
        !lock(Document.prototype, "execCommand", blockedExec) ||
        !lock(document, "execCommand", blockedExec)) {
      return;
    }
    // Prevent default browser copy events, including prototype bypasses.
    // The listener stays active throughout this agent tab's lifetime.
    document.addEventListener("copy", (event) => event.preventDefault(), true);
    document.addEventListener("cut", (event) => event.preventDefault(), true);
    state.ready = true;
  } catch {
    return;
  }

  Object.defineProperty(globalThis, mark, {
    configurable: false,
    writable: false,
    value: Object.freeze({
      get ready() {
        return state.ready &&
          clipboard.writeText === writeText &&
          clipboard.write === write &&
          Object.getPrototypeOf(clipboard).writeText === writeText &&
          Object.getPrototypeOf(clipboard).write === write &&
          document.execCommand === blockedExec &&
          Document.prototype.execCommand === blockedExec;
      },
      begin() {
        if (!this.ready || state.armed) return false;
        state.armed = true;
        state.invalid = false;
        state.writes = [];
        state.pending = [];
        return true;
      },
      async finish() {
        if (!state.armed) return { status: "not_armed" };
        // End capture after pending async blob conversion settles. Native
        // methods stay blocked even after the current turn is complete.
        await Promise.allSettled([...state.pending]);
        const result = {
          status: this.ready && !state.invalid && state.writes.length === 1
            ? "captured" : "unverified",
          text: state.writes.length === 1 ? state.writes[0] : "",
        };
        state.armed = false;
        state.writes = [];
        state.pending = [];
        return result;
      },
    }),
  });
})();
