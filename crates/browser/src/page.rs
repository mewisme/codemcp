//! Scripts run inside the page. They only READ the DOM or mark elements with a `data-cm-ref` attribute; input is
//! delivered through real DevTools input events, never by calling page handlers from script.

/// Collects visible interactive elements (marking them `e1`, `e2` ...) and the page text.
pub const SNAPSHOT_JS: &str = r#"(() => {
  document.querySelectorAll('[data-cm-ref]').forEach((e) => e.removeAttribute('data-cm-ref'));
  const sel = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=tab],[onclick],[contenteditable=""],[contenteditable=true]';
  const out = [];
  let n = 0;
  for (const el of document.querySelectorAll(sel)) {
    if (n >= 200) break;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    if (r.width < 1 || r.height < 1 || st.visibility === 'hidden' || st.display === 'none') continue;
    n += 1;
    const ref = 'e' + n;
    el.setAttribute('data-cm-ref', ref);
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    const label = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    const item = { ref, tag, name: label };
    if (type) item.type = type;
    if (tag === 'a') item.href = String(el.href).slice(0, 300);
    if ((tag === 'input' || tag === 'textarea') && type !== 'password') item.value = String(el.value || '').slice(0, 120);
    if (type === 'password') item.sensitive = true;
    if (el.disabled) item.disabled = true;
    out.push(item);
  }
  const text = (document.body ? document.body.innerText : '').slice(0, 20000);
  return JSON.stringify({ url: location.href, title: document.title, text, elements: out });
})()"#;

/// Locates an element by ref; returns its centre in viewport coordinates, or an error string.
pub fn locate_js(reference: &str) -> String {
    format!(
        r#"(() => {{
  const el = document.querySelector('[data-cm-ref="{reference}"]');
  if (!el) return JSON.stringify({{ error: 'no such element; take a new snapshot' }});
  el.scrollIntoView({{ block: 'center', inline: 'center' }});
  const r = el.getBoundingClientRect();
  const type = (el.getAttribute('type') || '').toLowerCase();
  return JSON.stringify({{ x: r.left + r.width / 2, y: r.top + r.height / 2, password: type === 'password', tag: el.tagName.toLowerCase(), disabled: !!el.disabled }});
}})()"#
    )
}

/// Focuses (and selects the content of) an element by ref.
pub fn focus_js(reference: &str) -> String {
    format!(
        r#"(() => {{
  const el = document.querySelector('[data-cm-ref="{reference}"]');
  if (!el) return JSON.stringify({{ error: 'no such element; take a new snapshot' }});
  const type = (el.getAttribute('type') || '').toLowerCase();
  if (type === 'password') return JSON.stringify({{ error: 'password' }});
  el.focus();
  if (el.select) el.select();
  return JSON.stringify({{ ok: true }});
}})()"#
    )
}

/// Whether `reference` is a ref this crate generated (`e` followed by digits): refs are interpolated into scripts.
pub fn valid_ref(reference: &str) -> bool {
    reference.len() <= 8
        && reference
            .strip_prefix('e')
            .is_some_and(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_digit()))
}
