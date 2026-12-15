/*codemcp:auth*/(async () => {
  const locationURL = new URL(window.location.href);
  const originOK = locationURL.origin === __ORIGIN__;
  const incognito = locationURL.pathname === "/new" && Boolean(document.querySelector(__INCOGNITO__));
  let authenticated = false;
  let authKnown = false;
  try {
    // Same-origin session proof: only the HTTP status and whether the JSON array has an organization are read.
    const response = await fetch(__ORIGIN__ + "/api/organizations", {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      headers: { "accept": "application/json" }
    });
    authKnown = response.status === 401 || response.status === 403;
    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    if (response.ok && contentType.includes("application/json")) {
      authKnown = true;
      const payload = await response.json();
      authenticated = Array.isArray(payload) && payload.length > 0;
    }
  } catch (_) {}
  const composer = Boolean(document.querySelector(__COMPOSER__));
  return { origin_ok: originOK, fresh_surface: incognito, authenticated, auth_known: authKnown, composer, account: null };
})()
