/*codemcp:auth*/(async () => {
  const locationURL = new URL(window.location.href);
  const originOK = locationURL.origin === __ORIGIN__;
  const temporaryChat = locationURL.pathname === "/" && locationURL.searchParams.get("temporary-chat") === "true";
  let authenticated = false;
  let account = null;
  let authKnown = false;
  try {
    const response = await fetch(__ORIGIN__ + "/api/auth/session", {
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
      const user = payload && payload.user;
      const userOK = Boolean(user && typeof user === "object" && !Array.isArray(user) && Object.keys(user).length > 0);
      const noError = Boolean(payload && !payload.error);
      let expiryOK = true;
      if (payload && payload.expires) {
        const expiresAt = Date.parse(payload.expires);
        expiryOK = Number.isFinite(expiresAt) && expiresAt > Date.now();
      }
      authenticated = userOK && noError && expiryOK;
      if (authenticated) {
        account = {
          name: typeof user.name === "string" ? user.name : "",
          email: typeof user.email === "string" ? user.email : ""
        };
      }
    }
  } catch (_) {}
  const composer = Boolean(document.querySelector('__COMPOSER_RAW__'));
  return {
    origin_ok: originOK,
    temporary_chat: temporaryChat,
    authenticated,
    auth_known: authKnown,
    composer,
    account
  };
})()