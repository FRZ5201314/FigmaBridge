#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { readBridgeInfo } from "./pairing.js";
import { validateDesign } from "./protocol.js";
import { readDesignFile, readDeltaFile } from "./design-files.js";
import { compareDesigns } from "./design-comparison.js";
import { createDesignDelta, publishNewFile, restoreDesignDelta } from "./design-delta.js";

const mode = process.argv[2] || "help";
const entry = fileURLToPath(new URL("./server.js",import.meta.url));
const manifest = fileURLToPath(new URL("../dist/manifest.json",import.meta.url));
const config = {mcpServers:{figmabridge:{command:process.execPath,args:[entry]}}};

// 配对凭据只交给本地交互终端或系统剪贴板，不通过 MCP 返回。
function pair() {
  if (!process.stdout.isTTY) throw new Error("Run pair in an interactive local terminal.");
  execFileSync(process.execPath,[entry,"--start"],{windowsHide:true,stdio:"pipe"});
  const info = readBridgeInfo();
  if (!info || !info.token) throw new Error("No running bridge.");
  const text = info.port + "\n" + info.token;
  if (process.platform === "win32" || process.platform === "darwin") {
    execFileSync(process.platform === "win32" ? "clip.exe" : "pbcopy", [], {input:text,windowsHide:true});
    console.log("Pairing copied. Paste only into FigmaBridge.");
  } else console.log("Paste only into FigmaBridge:\n" + text);
}

try {
  if (mode === "config") console.log(JSON.stringify(config,null,2));
  else if (mode === "doctor") {
    // 诊断不拉起后台服务，也不把配对信息或设计文件名回显到终端。
    const { diagnose }=await import("./doctor.js");
    const report=await diagnose();
    console.log(JSON.stringify(report,null,2));
    if (!report.ok) process.exitCode=1;
  }
  else if (mode === "setup") {
    await import("../scripts/build.js");
    console.log("Figma development manifest: " + manifest);
    console.log(JSON.stringify(config,null,2));
    console.log("Next: node src/cli.js pair");
  } else if (mode === "pair") pair();
  else if (["status","start","stop"].includes(mode)) {
    execFileSync(process.execPath,[entry,"--"+mode],{stdio:"inherit",windowsHide:true});
  } else if (mode === "compare") {
    // 离线核对两份导出物，无需启动本机服务或连接 Figma。
    const [before,after,offset=0,limit=100]=process.argv.slice(3);
    console.log(JSON.stringify(compareDesigns(readDesignFile(before),readDesignFile(after),
      {offset:Number(offset),limit:Number(limit)})));
  } else if (mode === "delta" || mode === "restore") {
    const [baseline,input,output]=process.argv.slice(3);
    if (!output || process.argv.length!==6) throw new Error("Specify the baseline, input and new output file.");
    const before=readDesignFile(baseline);
    if (mode==="delta") {
      const {delta,summary}=createDesignDelta(before,readDesignFile(input));
      publishNewFile(output,delta);
      console.log(JSON.stringify({path:output,...summary}));
    } else {
      const pkg=restoreDesignDelta(before,readDeltaFile(input));
      const bytes=publishNewFile(output,pkg);
      console.log(JSON.stringify({path:output,bytes,version:pkg.version,nodes:pkg.nodes.length,assets:pkg.assets.length}));
    }
  } else if (mode === "validate") {
    const data=validateDesign(JSON.parse(fs.readFileSync(process.argv[3],"utf8")));
    console.log(JSON.stringify({version:data.version,nodes:data.nodes.length,layers:data.design.layers.length,assets:data.assets.length}));
  } else {
    console.log("figmabridge setup | config | doctor | start | status | pair | stop | validate <package> | compare <before> <after> [offset] [limit]");
    console.log("figmabridge delta <base> <new> <output.figdelta.json> | restore <base> <delta> <output.figdesign.json>");
    if (mode !== "help") process.exitCode = 1;
  }
} catch(error) {
  console.error(error.message);
  process.exitCode = 1;
}
