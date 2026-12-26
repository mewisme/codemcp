/** Puts exactly `text` on the clipboard; true when it got there. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const item = document.createElement("textarea");
    item.value = text;
    item.setAttribute("aria-hidden", "true");
    item.style.position = "fixed";
    item.style.opacity = "0";
    document.body.append(item);
    item.select();
    let ok: boolean;
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    item.remove();
    return ok;
  }
}
