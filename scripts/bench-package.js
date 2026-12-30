import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Bridge } from "../src/bridge.js";

const cases = [[1,32],[128,32],[1024,8]];
const MiB = 1024*1024;

/** 仅对照写盘阶段。输入提前展开为平坦字符串，PNG 占位数据不参与图片解码。 */
async function measure([count,size],method) {
  const root = path.resolve(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root,"figmabridge-write-"));
  process.env.FIGMABRIDGE_DATA_DIR = dir;
  try {
    const bridge = new Bridge({port:0});
    const pkg = {
      nodes:Array.from({length:1000},(_,i)=>({id:"1:"+i,name:"示例图层"+i})),
      design:{selectedNodeName:"商品页",selectedNodeId:"1:1"},
      assets:Array.from({length:count},(_,i)=>({
        path:"layers/"+i+".png",mimeType:"image/png",
        dataBase64:("iVBORw0KGgo"+i).padEnd(size*MiB/count,"A")
      }))
    };
    for (const asset of pkg.assets) asset.dataBase64.charCodeAt(asset.dataBase64.length-1);
    global.gc();
    const base = process.resourceUsage().maxRSS;
    const start = performance.now();
    let saved;
    if (method==="whole") {
      // 对照旧实现，在独立目录写入完整 JSON。
      const text = JSON.stringify(pkg), filePath = path.join(dir,"whole.json");
      fs.writeFileSync(filePath,text,{encoding:"utf8",flag:"wx"});
      saved = {filePath,bytes:Buffer.byteLength(text)};
    } else saved = await bridge.writePackageFile(pkg,{nodeId:"1:1"});
    const ms = performance.now()-start, rssMiB = (process.resourceUsage().maxRSS-base)/1024;
    // 校验在计时和峰值采样后进行，避免读回的数据计入写入开销。
    const expected = Buffer.from(JSON.stringify(pkg));
    assert.equal(saved.bytes,expected.length);
    assert.ok(fs.readFileSync(saved.filePath).equals(expected));
    return {ms,rssMiB};
  } finally {
    if (path.dirname(dir)===root && path.basename(dir).startsWith("figmabridge-write-"))
      fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
  }
}

if (process.argv[2]==="sample") {
  console.log(JSON.stringify(await measure(cases[Number(process.argv[3])],process.argv[4])));
} else {
  // 各轮使用独立进程，以免上一轮的历史峰值影响下一轮。
  const rows = [];
  for (const [i,[images,encodedMiB]] of cases.entries()) {
    for (const method of ["whole","segmented"]) {
      const samples = Array.from({length:3},()=>JSON.parse(execFileSync(process.execPath,
        ["--expose-gc",fileURLToPath(import.meta.url),"sample",String(i),method],{encoding:"utf8"})));
      const median = key=>Number(samples.map(s=>s[key]).sort((a,b)=>a-b)[1].toFixed(1));
      rows.push({images,encodedMiB,method,ms:median("ms"),peakRssIncreaseMiB:median("rssMiB")});
    }
  }
  console.table(rows);
}
