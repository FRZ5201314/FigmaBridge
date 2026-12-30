import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

/** 先校验两个入口和清单，避免语法错误导致桌面插件只更新了一半。 */
export function writePluginFiles(dir,{code,ui,manifest}) {
  const entry = JSON.parse(manifest);
  if (entry.main !== "code.js" || entry.ui !== "ui.html") throw new Error("Unexpected plugin entry points.");
  const script = ui.match(/<script>([\s\S]*?)<\/script>/);
  if (!script) throw new Error("Missing plugin UI script.");
  new vm.Script(code,{filename:entry.main});
  new vm.Script(script[1],{filename:entry.ui});

  fs.mkdirSync(dir,{recursive:true});
  // 桌面端监听开发清单。内容未变时完全跳过写入，避免构建或测试时触发重复加载。
  function update(name,text) {
    const file = path.join(dir,name), bytes = Buffer.from(text);
    if (fs.existsSync(file) && fs.readFileSync(file).equals(bytes)) return;
    fs.writeFileSync(file,bytes);
  }
  update(entry.main,code);
  update(entry.ui,ui);
  update("manifest.json",manifest);
}
