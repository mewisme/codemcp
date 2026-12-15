/*codemcp:challenge*/(()=>{__PRELUDE__
const text=((document.body&&document.body.innerText)||'').slice(0,4000);
const challenge=Boolean(document.querySelector('iframe[src*="recaptcha"],iframe[src*="hcaptcha"],#captcha-form,.g-recaptcha'))||/unusual traffic|verify it.?s you|verify you are human|are you a robot|solve the captcha/i.test(text)||/\/sorry\//.test(location.pathname);
const login=[...document.querySelectorAll(__SIGN_IN__)].some(visible)||[...document.querySelectorAll('input[type="password"],input[type="email"]')].some(visible);
return {challenge:Boolean(challenge),login:Boolean(login)};})()
