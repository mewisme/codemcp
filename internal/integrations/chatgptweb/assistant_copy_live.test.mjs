import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { test } from "node:test"

const { JSDOM } = createRequire(
  new URL("../../../desktop/package.json", import.meta.url)
)("jsdom")
const guard = readFileSync(new URL("./assistant_copy_guard.js", import.meta.url), "utf8")
const go = readFileSync(new URL("./assistant_copy_live.go", import.meta.url), "utf8")
const delimiter = String.fromCharCode(96)
const prefix = "const expression = " + delimiter
const start = go.indexOf(prefix) + prefix.length
const end = go.indexOf(delimiter, start)
assert.ok(start >= prefix.length && end > start)
const expression = go.slice(start, end)

function fixture({withGuard=true, duplicate=false, copyMode="text"} = {}) {
  const html = [
    "<!doctype html><html><body>",
    '<div data-turn-key="previous"><div data-conversation-role="assistant">Previous</div>',
    '<div class="turn-action-controls"><button aria-label="Copy">Prior</button></div></div>',
    '<div data-turn-key="latest"><div data-conversation-role="assistant">Answer</div>',
    '<div class="markdown"><pre><button aria-label="Copy">Code</button></pre></div>',
    '<div class="turn-action-controls"><button id="final" aria-label="Copy">Final</button>',
    duplicate ? '<button aria-label="Copy">Duplicate</button>' : "",
    "</div></div></body></html>",
  ].join("")
  const dom = new JSDOM(html, {
    url:"https://chatgpt.com/?temporary-chat=true", runScripts:"outside-only",
  })
  const {window} = dom
  const nativeWrites=[], nativeExecs=[]
  const clipboardPrototype = {
    writeText(value){nativeWrites.push(value);return Promise.resolve()},
    write(items){nativeWrites.push(items);return Promise.resolve()},
  }
  const clipboard = Object.create(clipboardPrototype)
  Object.defineProperty(window.navigator,"clipboard",{configurable:true,value:clipboard})
  Object.defineProperty(window.Document.prototype,"execCommand",{
    configurable:true,writable:true,
    value(cmd){nativeExecs.push(cmd);return true},
  })
  Object.defineProperty(window.HTMLElement.prototype,"getClientRects",{
    value:()=>[{width:100,height:20}],
  })
  let clicks=0
  window.document.getElementById("final").addEventListener("click",()=>{
    clicks++
    if(copyMode==="text") {
      void window.navigator.clipboard.writeText("# Original\n\n**bold**")
    }
    if(copyMode==="item") {
      void window.navigator.clipboard.write([
        {getType:async()=>({text:async()=>"## ClipboardItem"})},
      ])
    }
  })
  if(withGuard) window.eval(guard)
  return {
    window,nativeWrites,nativeExecs,
    get clicks(){return clicks},
    capture:async(key="latest")=>window.eval(expression.replace("%s",JSON.stringify(key))),
    close:()=>window.close(),
  }
}
test("final Copy preserves Markdown without native clipboard writes", async()=>{
  const f=fixture()
  try{
    assert.equal(f.window.__codemcpPageCopyGate.ready,true)
    const result=await f.capture()
    assert.deepEqual(JSON.parse(JSON.stringify(result)),{
      status:"captured",text:"# Original\n\n**bold**",
    })
    assert.equal(f.clicks,1)
    assert.deepEqual(f.nativeWrites,[])
    await f.window.navigator.clipboard.writeText("later")
    assert.deepEqual(f.nativeWrites,[])
    const e=new f.window.Event("copy",{cancelable:true})
    f.window.document.dispatchEvent(e)
    assert.equal(e.defaultPrevented,true)
    assert.equal(f.window.Document.prototype.execCommand.call(f.window.document,"copy"),false)
    assert.deepEqual(f.nativeExecs,[])
  }finally{f.close()}
})
test("ClipboardItem.text/plain is intercepted without native writes",async()=>{
  const f=fixture({copyMode:"item"})
  try{
    assert.deepEqual(JSON.parse(JSON.stringify(await f.capture())),{
      status:"captured",text:"## ClipboardItem",
    })
    assert.deepEqual(f.nativeWrites,[])
  }finally{f.close()}
})
for(const scenario of [
  {name:"guard missing",options:{withGuard:false},status:"guard_not_ready",clicks:0},
  {name:"multiple buttons",options:{duplicate:true},status:"ambiguous_copy",clicks:0},
  {name:"no captured content",options:{copyMode:"none"},status:"no_verified_markdown",clicks:1},
]){
  test("fails closed: "+scenario.name,async()=>{
    const f=fixture(scenario.options)
    try{
      const result=await f.capture()
      assert.equal(result.status,scenario.status)
      assert.equal(f.clicks,scenario.clicks)
      assert.deepEqual(f.nativeWrites,[])
    }finally{f.close()}
  })
}
test("cannot select a previous assistant turn",async()=>{
  const f=fixture()
  try{
    assert.equal((await f.capture("previous")).status,"turn_changed")
    assert.equal(f.clicks,0)
    assert.deepEqual(f.nativeWrites,[])
  }finally{f.close()}
})
