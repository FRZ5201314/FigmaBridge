import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const plugin = new URL("../dist/", import.meta.url);
const html = fs.readFileSync(new URL("ui.html", plugin), "utf8");

/** 运行实际 iframe 脚本。模拟 Figma 禁用 localStorage，轮询由测试控制。 */
export function openUi(fetch) {
  const elements = new Map();
  const messages = [];
  const timers = new Set();
  const window = {};
  // 保留动态列表和文本，验证用户输入仅作为文字呈现。
  function element() {
    return {children:[],style:{},append(...items){this.children.push(...items);},
      setAttribute(key,value){this[key]=value;},removeAttribute(key){delete this[key];},focus(){},
      set textContent(value){this.content=value;this.children=[];},
      get textContent(){return (this.content||"")+this.children.map(c=>c.textContent).join("");}};
  }
  function getElementById(id) {
    if (!elements.has(id)) elements.set(id, Object.assign(element(),{
      hidden: id === "fallback",
      querySelectorAll: () => [], select() {},
      value: id === "bridgePort" ? "45814" : "",
      addEventListener(type, fn) { this[type] = fn; },
    }));
    return elements.get(id);
  }
  const ctx = vm.createContext({
    window, fetch, AbortController, Blob,
    document: { documentElement: {}, body:{}, getElementById, querySelectorAll: () => [],
      createElement:element,execCommand:()=>{
        window.copyAttempts=(window.copyAttempts||0)+1;
        return window.copyAllowed;
      } },
    parent: { postMessage: ({ pluginMessage }) => messages.push(pluginMessage) },
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(id) { timers.delete(id); },
  });
  vm.runInContext(html.split("<script>")[1].split("</script>")[0], ctx);
  assert.equal(messages.at(-1).type, "load-pairing");
  const restore = () => window.onmessage({
    data: { pluginMessage: { type: "pairing-loaded", saved: { port: 45814, token: "local-test" } } },
  });
  return { window, messages, timers, restore, element: getElementById, context:ctx };
}
