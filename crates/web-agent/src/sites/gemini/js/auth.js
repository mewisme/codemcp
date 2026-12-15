/*codemcp:auth*/(()=>{__PRELUDE__
// No cookie, token or storage value is read, and no account name or email: Gemini has no JSON session endpoint, so
// the sign-in proof is the page itself (a signed-in account control and no visible "Sign in" link).
const locationURL = new URL(window.location.href);
const originOK = locationURL.origin === __ORIGIN__;
const fresh = /^(\/u\/\d+)?\/app\/?$/.test(locationURL.pathname) && document.querySelectorAll(__USER_TURN__).length === 0;
const signIn = [...document.querySelectorAll(__SIGN_IN__)].some(visible) || [...document.querySelectorAll('a,button')].filter(visible).some(el => /^sign in$/i.test((el.innerText || el.textContent || '').trim()));
const account = [...document.querySelectorAll(__ACCOUNT__)].some(visible);
const composer = [...document.querySelectorAll(__COMPOSER__)].filter(visible).length > 0;
return { origin_ok: originOK, fresh_surface: fresh, authenticated: originOK && account && !signIn, auth_known: signIn || account, composer, account: null };
})()
