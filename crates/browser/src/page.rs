//! Scripts run inside the page. They only READ the DOM or mark elements with a `data-cm-ref` attribute (stamped with
//! the snapshot generation on the document root); input is delivered through real browser input events, never by
//! calling page handlers from script. Every value that reaches a script is embedded as a JSON string literal, so page
//! content and caller text can never become code.

use serde_json::Value;

/// Shared helpers every script starts with: roles, accessible names and visibility.
const PRELUDE: &str = r#"
const roleOf = (el) => {
  const a = el.getAttribute('role');
  if (a) return a.split(/\s+/)[0];
  const t = el.tagName.toLowerCase();
  const ty = (el.getAttribute('type') || '').toLowerCase();
  if (t === 'a') return el.hasAttribute('href') ? 'link' : 'generic';
  if (t === 'button' || t === 'summary') return 'button';
  if (t === 'select') return el.multiple ? 'listbox' : 'combobox';
  if (t === 'textarea') return 'textbox';
  if (t === 'input') {
    if (['button', 'submit', 'reset', 'image'].includes(ty)) return 'button';
    if (ty === 'checkbox') return 'checkbox';
    if (ty === 'radio') return 'radio';
    if (ty === 'range') return 'slider';
    if (ty === 'search') return 'searchbox';
    if (ty === 'file') return 'file';
    return 'textbox';
  }
  if (/^h[1-6]$/.test(t)) return 'heading';
  if (t === 'img') return 'img';
  if (t === 'table') return 'table';
  return t;
};
const nameOf = (el) => {
  const label = el.labels && el.labels[0] ? el.labels[0].innerText : '';
  const own = el.tagName.toLowerCase() === 'input' && ['button', 'submit', 'reset'].includes((el.getAttribute('type') || '').toLowerCase()) ? el.value : '';
  return String(el.getAttribute('aria-label') || label || el.innerText || own || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || el.getAttribute('name') || '').trim().replace(/\s+/g, ' ').slice(0, 120);
};
const visible = (el) => {
  const r = el.getBoundingClientRect();
  const st = getComputedStyle(el);
  return r.width >= 1 && r.height >= 1 && st.visibility !== 'hidden' && st.display !== 'none';
};
"#;

/// A JSON string literal for `s`, safe to embed in a script.
fn lit(s: &str) -> String {
    Value::String(s.to_owned()).to_string()
}

/// How an element is named by a tool: a snapshot reference or a CSS selector.
#[derive(Debug, Clone, Copy)]
pub enum ElementRef<'a> {
    /// A reference (`e3`) from the latest snapshot of this tab, checked against its generation.
    Ref(&'a str, u64),
    /// A CSS selector; the first visible match is used.
    Selector(&'a str),
}

/// Script lines that bind `el` to the named element or return an error object.
fn find_snippet(target: ElementRef<'_>) -> String {
    match target {
        ElementRef::Ref(r, g) => format!(
            r#"if (document.documentElement.getAttribute('data-cm-gen') !== '{g}') return JSON.stringify({{ error: 'stale', message: 'that element reference is stale: the page changed or a newer snapshot was taken; take a new browser_snapshot' }});
  const el = document.querySelector('[data-cm-ref=' + {r} + ']');
  if (!el) return JSON.stringify({{ error: 'missing', message: 'no such element in the latest snapshot; take a new browser_snapshot' }});"#,
            r = lit(r)
        ),
        ElementRef::Selector(s) => format!(
            r#"let el = null;
  try {{ el = Array.from(document.querySelectorAll({s})).find(visible) || null; }} catch (e) {{ return JSON.stringify({{ error: 'selector', message: 'that is not a valid CSS selector' }}); }}
  if (!el) return JSON.stringify({{ error: 'missing', message: 'no visible element matches that selector' }});"#,
            s = lit(s)
        ),
    }
}

/// Collects visible interactive elements (marking them `e<start+1>`, `e<start+2>` ... for generation `gen`: numbers
/// continue across snapshots, so a reference of an older snapshot names nothing in a newer one), the page text from
/// `offset` and the tables. `with_text` false returns elements only (the `actionables` view).
pub fn snapshot_js(
    gen_id: u64,
    start: u64,
    offset: usize,
    limit: usize,
    with_text: bool,
    annotate: bool,
) -> String {
    format!(
        r#"(() => {{
{PRELUDE}
  document.querySelectorAll('[data-cm-ref]').forEach((e) => e.removeAttribute('data-cm-ref'));
  document.documentElement.setAttribute('data-cm-gen', '{gen_id}');
  const sel = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[role=option],[onclick],[contenteditable=""],[contenteditable=true]';
  const out = [];
  let n = 0;
  let more = false;
  for (const el of document.querySelectorAll(sel)) {{
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (!(type === 'file' || visible(el))) continue;
    if (n >= {limit}) {{ more = true; break; }}
    n += 1;
    const ref = 'e' + ({start} + n);
    el.setAttribute('data-cm-ref', ref);
    const tag = el.tagName.toLowerCase();
    const item = {{ ref, tag, role: roleOf(el), name: nameOf(el) }};
    if (type) item.type = type;
    if (tag === 'a') item.href = String(el.href).slice(0, 300);
    if ((tag === 'input' || tag === 'textarea') && type !== 'password') item.value = String(el.value || '').slice(0, 120);
    if (type === 'password') item.sensitive = true;
    if (el.disabled) item.disabled = true;
    if (el.checked) item.checked = true;
    if ({annotate}) {{
      const r = el.getBoundingClientRect();
      item.box = {{ x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }};
    }}
    out.push(item);
  }}
  const result = {{ url: location.href, title: document.title, elements: out, moreElements: more, devicePixelRatio: window.devicePixelRatio, viewport: {{ width: innerWidth, height: innerHeight }}, scroll: {{ x: Math.round(scrollX), y: Math.round(scrollY) }} }};
  if ({with_text}) {{
    const full = document.body ? document.body.innerText : '';
    const page = 20000;
    result.text = full.slice({offset}, {offset} + page);
    result.hasMore = full.length > {offset} + page;
    result.nextOffset = result.hasMore ? {offset} + page : null;
    result.totalChars = full.length;
    result.tables = Array.from(document.querySelectorAll('table')).slice(0, 20).map((t, i) => {{
      const head = t.tHead && t.tHead.rows[0] ? Array.from(t.tHead.rows[0].cells) : (t.rows[0] ? Array.from(t.rows[0].cells) : []);
      return {{ id: t.id || ('table-' + i), rows: t.rows.length, columns: head.length, headers: head.slice(0, 12).map((c) => c.innerText.trim().replace(/\s+/g, ' ').slice(0, 60)) }};
    }});
  }}
  return JSON.stringify(result);
}})()"#
    )
}

/// Resolves an element, scrolls it into view and reports where it is and what it is.
pub fn locate_js(target: ElementRef<'_>) -> String {
    let find = find_snippet(target);
    format!(
        r#"(() => {{
{PRELUDE}
  {find}
  el.scrollIntoView({{ block: 'center', inline: 'center' }});
  const r = el.getBoundingClientRect();
  const type = (el.getAttribute('type') || '').toLowerCase();
  return JSON.stringify({{ x: r.left + r.width / 2, y: r.top + r.height / 2, password: type === 'password', tag: el.tagName.toLowerCase(), type, role: roleOf(el), name: nameOf(el), disabled: !!el.disabled, file: type === 'file' }});
}})()"#
    )
}

/// [`locate_js`] for an upload: a selector also reaches a file input that is not shown, and a file input that is
/// found is marked so [`UPLOAD_MARK_JS`] names exactly it.
pub fn upload_target_js(target: ElementRef<'_>) -> String {
    let find = match target {
        ElementRef::Ref(..) => find_snippet(target),
        ElementRef::Selector(s) => format!(
            r#"let el = null;
  try {{ const all = Array.from(document.querySelectorAll({s})); el = all.find(visible) || all.find((e) => e.type === 'file') || null; }} catch (e) {{ return JSON.stringify({{ error: 'selector', message: 'that is not a valid CSS selector' }}); }}
  if (!el) return JSON.stringify({{ error: 'missing', message: 'no visible element or file input matches that selector' }});"#,
            s = lit(s)
        ),
    };
    format!(
        r#"(() => {{
{PRELUDE}
  {find}
  document.querySelectorAll('[data-cm-upload]').forEach((e) => e.removeAttribute('data-cm-upload'));
  const file = String(el.type).toLowerCase() === 'file' && el.tagName === 'INPUT';
  if (file) {{ el.setAttribute('data-cm-upload', ''); return JSON.stringify({{ file }}); }}
  el.scrollIntoView({{ block: 'center', inline: 'center' }});
  const r = el.getBoundingClientRect();
  return JSON.stringify({{ file, x: r.left + r.width / 2, y: r.top + r.height / 2 }});
}})()"#
    )
}

/// The file input [`upload_target_js`] marked (the mark is removed).
pub const UPLOAD_MARK_JS: &str = "(() => { const e = document.querySelector('[data-cm-upload]'); if (e) e.removeAttribute('data-cm-upload'); return e; })()";

/// Where a typed character would go: `password`, `frame` (focus is in a frame this script cannot look into) or `ok`.
/// Open shadow roots and frames of the same origin are followed.
pub const TYPING_TARGET_JS: &str = r#"(() => {
  let a = document.activeElement;
  for (;;) {
    if (!a) return 'ok';
    if (a.shadowRoot && a.shadowRoot.activeElement) { a = a.shadowRoot.activeElement; continue; }
    if (a.tagName === 'IFRAME' || a.tagName === 'FRAME' || (a.tagName === 'OBJECT' && a.contentWindow)) {
      let d = null;
      try { d = a.contentDocument; } catch (e) {}
      if (!d) return 'frame';
      a = d.activeElement;
      continue;
    }
    return a.tagName === 'INPUT' && String(a.type).toLowerCase() === 'password' ? 'password' : 'ok';
  }
})()"#;

/// Focuses (and selects the content of) an element, refusing password fields.
pub fn focus_js(target: ElementRef<'_>) -> String {
    let find = find_snippet(target);
    format!(
        r#"(() => {{
{PRELUDE}
  {find}
  const type = (el.getAttribute('type') || '').toLowerCase();
  if (type === 'password') return JSON.stringify({{ error: 'password' }});
  el.focus();
  if (el.select) el.select();
  return JSON.stringify({{ ok: true }});
}})()"#
    )
}

/// Picks an option of a native `<select>` by value, then by visible label, and fires `input` and `change`.
pub fn select_js(target: ElementRef<'_>, option: &str) -> String {
    let find = find_snippet(target);
    format!(
        r#"(() => {{
{PRELUDE}
  {find}
  if (el.tagName.toLowerCase() !== 'select') return JSON.stringify({{ error: 'not_select', message: 'that element is not a native select' }});
  const want = {option};
  const opts = Array.from(el.options);
  const hit = opts.find((o) => o.label.trim() === want.trim()) || opts.find((o) => o.value === want);
  if (!hit) return JSON.stringify({{ error: 'no_option', message: 'no option has that visible label or value', options: opts.slice(0, 30).map((o) => o.label.trim().slice(0, 60)) }});
  if (hit.disabled) return JSON.stringify({{ error: 'disabled', message: 'that option is disabled' }});
  // By position, not by value: several options may share one. A multiple select keeps what was already chosen.
  if (el.multiple) hit.selected = true; else el.selectedIndex = hit.index;
  el.dispatchEvent(new Event('input', {{ bubbles: true }}));
  el.dispatchEvent(new Event('change', {{ bubbles: true }}));
  return JSON.stringify({{ ok: true, value: hit.value, label: hit.label.trim().slice(0, 80) }});
}})()"#,
        option = lit(option)
    )
}

/// Reads the accessible names of the referenced elements of the latest snapshot (`x-ref` extraction).
pub fn ref_names_js(refs: &[String], gen_id: u64) -> String {
    let list = serde_json::to_string(refs).unwrap_or_else(|_| "[]".to_owned());
    format!(
        r#"(() => {{
{PRELUDE}
  if (document.documentElement.getAttribute('data-cm-gen') !== '{gen_id}') return JSON.stringify({{ error: 'stale' }});
  const out = {{}};
  for (const r of {list}) {{
    const el = document.querySelector('[data-cm-ref=' + JSON.stringify(r) + ']');
    out[r] = el ? nameOf(el) : null;
  }}
  return JSON.stringify(out);
}})()"#
    )
}

/// Scrolls the page and reports the new position.
pub fn scroll_js(dx: i64, dy: i64) -> String {
    format!(
        r#"(() => {{
  window.scrollBy({{ left: {dx}, top: {dy}, behavior: 'instant' }});
  const de = document.documentElement;
  return JSON.stringify({{ x: Math.round(scrollX), y: Math.round(scrollY), maxX: Math.max(0, de.scrollWidth - innerWidth), maxY: Math.max(0, de.scrollHeight - innerHeight) }});
}})()"#
    )
}

/// One page of the links of the document.
pub fn links_js(limit: usize, offset: usize) -> String {
    format!(
        r#"(() => {{
  const all = [];
  const seen = new Set();
  for (const a of document.querySelectorAll('a[href]')) {{
    const href = String(a.href || '');
    if (!/^(https?:|mailto:|tel:)/i.test(href) || seen.has(href + '\n' + a.innerText)) continue;
    seen.add(href + '\n' + a.innerText);
    all.push({{ text: String(a.innerText || a.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 120), href: href.slice(0, 500) }});
  }}
  const links = all.slice({offset}, {offset} + {limit});
  return JSON.stringify({{ total: all.length, offset: {offset}, links, hasMore: all.length > {offset} + {limit}, nextOffset: all.length > {offset} + {limit} ? {offset} + {limit} : null }});
}})()"#
    )
}

/// The images of the document; with `include_data` each is fetched in the page and returned as base64 up to `max_bytes`
/// each and `budget` together. An image left out says why in `dataSkipped`.
pub fn images_js(limit: usize, include_data: bool, max_bytes: usize, budget: usize) -> String {
    format!(
        r#"(async () => {{
  const toB64 = (blob) => new Promise((res, rej) => {{ const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = () => rej(new Error('read failed')); r.readAsDataURL(blob); }});
  const seen = new Set();
  const found = [];
  for (const img of document.querySelectorAll('img')) {{
    const src = String(img.currentSrc || img.src || '').trim();
    if (!src || seen.has(src)) continue;
    seen.add(src);
    found.push({{ src: src.startsWith('data:') ? src.slice(0, 40) + '...' : src.slice(0, 500), full: src, alt: String(img.alt || '').trim().slice(0, 120), width: img.naturalWidth || img.width || 0, height: img.naturalHeight || img.height || 0 }});
    if (found.length >= {limit}) break;
  }}
  const out = [];
  let budget = {budget};
  for (const f of found) {{
    const e = {{ src: f.src, alt: f.alt, width: f.width, height: f.height }};
    if ({include_data}) {{
      try {{
        const resp = await fetch(f.full, {{ credentials: 'include' }});
        if (!resp.ok) {{ e.dataSkipped = 'http_' + resp.status; }}
        else {{
          const blob = await resp.blob();
          e.mimeType = blob.type || 'application/octet-stream';
          e.bytes = blob.size;
          if (blob.size > {max_bytes}) e.dataSkipped = 'max_bytes_exceeded';
          else if (blob.size > budget) e.dataSkipped = 'result_full';
          else {{ budget -= blob.size; e.data = await toB64(blob); }}
        }}
      }} catch (err) {{ e.dataSkipped = 'fetch_failed'; }}
    }}
    out.push(e);
  }}
  return JSON.stringify({{ total: found.length, images: out }});
}})()"#
    )
}

/// One page of the rows of a table by snapshot id (`table-N` or the table's own `id`).
pub fn table_rows_js(table_id: &str, offset: usize, limit: usize) -> String {
    format!(
        r#"(() => {{
  const id = {id};
  const m = /^table-(\d+)$/.exec(id);
  const table = m ? document.querySelectorAll('table')[Number(m[1])] : document.getElementById(id);
  if (!table || table.tagName.toLowerCase() !== 'table') return JSON.stringify({{ error: 'missing', message: 'no such table; take a browser_snapshot and use a table id from it' }});
  const rows = Array.from(table.rows);
  const page = rows.slice({offset}, {offset} + {limit}).map((r) => Array.from(r.cells).slice(0, 40).map((c) => c.innerText.trim().replace(/\s+/g, ' ').slice(0, 200)));
  return JSON.stringify({{ tableId: id, total: rows.length, offset: {offset}, rows: page, hasMore: rows.length > {offset} + {limit}, nextOffset: rows.length > {offset} + {limit} ? {offset} + {limit} : null }});
}})()"#,
        id = lit(table_id)
    )
}

/// Finds a cookie or consent dialog's accept button and reports where to click it.
pub const CONSENT_JS: &str = r#"(() => {
  const visible = (el) => { const r = el.getBoundingClientRect(); const st = getComputedStyle(el); return r.width >= 1 && r.height >= 1 && st.visibility !== 'hidden' && st.display !== 'none'; };
  const known = ['#onetrust-accept-btn-handler', '#accept-cookies', '#cookie-accept', '.cc-allow', '.cc-dismiss', 'button[id*="accept" i]', 'button[class*="accept" i]', '[aria-label*="accept all" i]', '[aria-label*="agree" i]'];
  const words = /^(accept( all)?( cookies)?|allow( all)?( cookies)?|i agree|agree|got it|ok|okay|continue|alle akzeptieren|tout accepter|aceptar( todo)?|đồng ý|chấp nhận)$/i;
  let hit = null;
  for (const s of known) { try { hit = Array.from(document.querySelectorAll(s)).find(visible); } catch (e) { hit = null; } if (hit) break; }
  if (!hit) hit = Array.from(document.querySelectorAll('button, [role=button], a')).find((el) => visible(el) && words.test(String(el.innerText || el.getAttribute('aria-label') || '').trim()) && el.closest('[id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i], [role=dialog], [aria-modal=true]'));
  if (!hit) return JSON.stringify({ found: false });
  const r = hit.getBoundingClientRect();
  return JSON.stringify({ found: true, x: r.left + r.width / 2, y: r.top + r.height / 2, name: String(hit.innerText || hit.getAttribute('aria-label') || '').trim().slice(0, 60) });
})()"#;

/// Whether `reference` is a ref this crate generated (`e` followed by digits): refs are interpolated into scripts.
pub fn valid_ref(reference: &str) -> bool {
    reference.len() <= 8
        && reference
            .strip_prefix('e')
            .is_some_and(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_digit()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caller_text_is_embedded_as_a_literal_never_as_code() {
        let evil = r#"');alert(1);//"#;
        let js = locate_js(ElementRef::Selector(evil));
        assert!(js.contains(&serde_json::to_string(evil).unwrap()));
        let sel = select_js(ElementRef::Ref("e1", 3), "\"; throw 1; \"");
        assert!(sel.contains(r#"\"; throw 1; \""#));
        assert!(table_rows_js("x\"y", 0, 5).contains(r#""x\"y""#));
    }

    #[test]
    fn refs_have_one_shape() {
        assert!(valid_ref("e12"));
        for bad in ["", "e", "12", "e1x", "E1", "e123456789", "e-1"] {
            assert!(!valid_ref(bad), "{bad}");
        }
    }
}
