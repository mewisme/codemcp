using System.Text.Json;

namespace CodeMcp.WebView2Trace;

internal static class DomScripts
{
    public static string Snapshot(string selector, int limit, bool markup)
    {
        var encoded = JsonSerializer.Serialize(selector);
        return $$$"""
        (()=>{
          const selector={{{encoded}}},limit={{{limit}}},markup={{{(markup ? "true" : "false")}}};
          const visible=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'};
          const attr=e=>Object.fromEntries(['role','data-testid','aria-label','aria-haspopup','aria-expanded',
            'aria-checked','aria-selected','aria-valuenow','aria-valuemin','aria-valuemax','data-state',
            'data-reasoning-slider','data-model-picker-power-slider','tabindex']
            .filter(k=>e.hasAttribute(k)).map(k=>[k,(e.getAttribute(k)||'').slice(0,120)]));
          const elements=[...document.querySelectorAll(selector)];
          return {url:location.protocol==='about:'?'about:blank':location.origin+location.pathname,ready:document.readyState,selector,count:elements.length,
            nodes:elements.slice(0,limit).map(e=>{const r=e.getBoundingClientRect();return {
              tag:e.tagName.toLowerCase(),attrs:attr(e),visible:visible(e),focused:document.activeElement===e,
              text:(e.innerText||e.textContent||'').replace(/\s+/g,' ').trim().slice(0,160),
              rect:{x:r.x,y:r.y,width:r.width,height:r.height},
              ...(markup?{html:e.outerHTML.slice(0,6000)}:{})
            }})};
        })()
        """;
    }

    public static string Point(string selector)
    {
        var encoded = JsonSerializer.Serialize(selector);
        return $$$"""
        (()=>{
          const nodes=[...document.querySelectorAll({{{encoded}}})];
          if(nodes.length!==1)return {ok:false,reason:'selector_not_unique',count:nodes.length};
          const element=nodes[0],r=element.getBoundingClientRect();
          if(!r.width||!r.height||getComputedStyle(element).visibility==='hidden')
            return {ok:false,reason:'element_not_visible'};
          const x=r.x+r.width/2,y=r.y+r.height/2;
          const hit=document.elementFromPoint(x,y);
          if(hit&&!element.contains(hit)&&!hit.contains(element))
            return {ok:false,reason:'element_obscured'};
          return {ok:true,x,y};
        })()
        """;
    }

    public static string Focus(string selector)
    {
        var encoded = JsonSerializer.Serialize(selector);
        return $$$"""
        (()=>{
          const nodes=[...document.querySelectorAll({{{encoded}}})];
          if(nodes.length!==1)return {ok:false,reason:'selector_not_unique',count:nodes.length};
          nodes[0].focus();
          return {ok:document.activeElement===nodes[0]};
        })()
        """;
    }
}
