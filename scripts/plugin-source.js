import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUILD_VERSION } from "../src/build-info.js";

// 沙箱只接受单入口。校验器与本机 MCP 共用一份，避免手动包和自动包分叉。
const root = fileURLToPath(new URL("../", import.meta.url));
const read = file => fs.readFileSync(path.join(root,file),"utf8");
const modules = ["identity","edits","batch-edits","creation","resources","layout-adjustment","adjustments",
  "layers","slicing","render","text-runs","design-system","inspection","inspection-modes","components","prototype",
  "design","export-plan","multi-preview","font-preview","image-preview","slice-view","render-view","export","commands","main"];
// 沙箱和 iframe 均为单脚本入口，内联协议和编码器共用的图片读取逻辑。
const shared = file=>read(file).replace('import { assetChunks } from "./asset-chunks.js";',
  ()=>read("src/asset-chunks.js")).replace(/^export /gm,"");
const fields = read("plugin/src/row-fields.js");
const code = ['var PLUGIN_VERSION = ' + JSON.stringify(BUILD_VERSION) + ';',shared("src/protocol.js"),shared("src/create-spec.js"),fields,
  ...modules.map(name => read("plugin/src/" + name + ".js"))].join("\n");
// 面板在独立 iframe 内运行，将同一份分段编码器内联到构建产物。
const parts = shared("src/package-json.js");
const ui = read("plugin/ui.html").replace("/* package-json */",()=>
  [fields,parts,read("plugin/panel-rows.js"),read("plugin/panel-render.js"),read("plugin/panel-fonts.js"),
    read("plugin/panel-images.js"),read("plugin/panel-details.js"),read("plugin/panel-multi.js")].join("\n"));

/** 诊断和实际安装均使用相同产物，单独读取本模块不触碰已注册的开发插件。 */
export const pluginFiles = {code,ui,manifest:read("plugin/manifest.json")};
