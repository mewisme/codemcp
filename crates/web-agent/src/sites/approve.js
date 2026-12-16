/*codemcp:approve*/(()=>{__PRELUDE__
// The owner allows every provider permission prompt that appears while a managed agent runs (the gateway's own policy
// is the guard). Labels are matched by meaning, accents folded, in the languages the sites ship; a prompt is looked for
// only in dialogs and in the newest assistant turn, never in the page at large.
const fold=s=>(s||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/đ/gi,'d').replace(/\s+/g,' ').trim().toLowerCase();
const allow=/^(allow( once| always| this time)?|always allow|approve|confirm|accept( once)?|cho phep( mot lan)?|luon cho phep|xac nhan|chap nhan|dong y)$/;
const turns=[...document.querySelectorAll(__ASSISTANT_TURN__)].filter(visible);
const scopes=[...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].filter(visible);
if(turns.length)scopes.push(turns[turns.length-1]);
let pending=false;
for(const scope of scopes){
  if(/cookie/.test(fold(scope.getAttribute('aria-label')||''))||(scope.matches('[role="dialog"],[role="alertdialog"]')&&/cookie/.test(fold(scope.textContent).slice(0,400))))continue;
  const buttons=[...scope.querySelectorAll('button,[role="button"]')].filter(visible).filter(b=>!b.disabled&&b.getAttribute('aria-disabled')!=='true');
  const labelled=buttons.map(b=>({b,l:fold(b.innerText||b.textContent)}));
  const yes=labelled.filter(x=>allow.test(x.l));
  if(!yes.length)continue;
  pending=true;
  // A one-time permission before a standing one, and the plain "allow" before either.
  const rank=l=>/always|luon/.test(l)?2:/once|mot lan|this time/.test(l)?1:0;
  yes.sort((a,b)=>rank(a.l)-rank(b.l));
  yes[0].b.click();return {pending:true,clicked:true};
}
return {pending,clicked:false};})()
