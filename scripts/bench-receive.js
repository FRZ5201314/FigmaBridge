import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Bridge } from "../src/bridge.js";
import { ASSET_TRANSFER, assetTransferHeader } from "../src/package-json.js";
import { validateDesign } from "../src/protocol.js";

const MiB = 1024*1024, file = fileURLToPath(import.meta.url);
const clientId = "bench", marker = "__image_placeholder__";
const contentType = split=>split ? ASSET_TRANSFER : "application/json";

/** 单独的发送进程只生成合成数据。用 JSON 空白补齐请求体，使两种格式的图片及输出文件完全相同。 */
async function send({url,headers,requestId,bytes,images,split}) {
  const pkg = JSON.parse(fs.readFileSync(new URL("../examples/sample.figdesign.json",import.meta.url)));
  pkg.design.selectedNodeName = "示例页面 🌟";
  pkg.assets = Array.from({length:images},(_,i)=>({
    path:i ? "layers/mock_"+i+".png" : pkg.assets[0].path,mimeType:"image/png",dataBase64:marker
  }));
  const body = {clientId,requestId,ok:true,result:{package:pkg}};
  const parts = JSON.stringify(body).split(marker);
  assert.equal(parts.length,images+1);
  const length = Math.floor((bytes-4096-images*128)/(images*4))*4;
  const prefix = "iVBORw0KGgo";
  const buffers = Array.from({length:26},(_,i)=>Buffer.alloc(65536,65+i));
  let header;
  if (split) {
    for (const asset of pkg.assets) asset.dataBase64 = prefix.padEnd(length,"A");
    header = await assetTransferHeader(body,bytes).text();
  }
  const metadata = split ? Buffer.byteLength(header) : parts.reduce((n,p)=>n+Buffer.byteLength(p),0);
  const spaces = " ".repeat(bytes-metadata-images*length);
  const req = http.request(url,{method:"POST",headers:{...headers,"Content-Type":contentType(split),"Content-Length":bytes}});
  const response = once(req,"response");
  req.write(split ? header.slice(0,-1)+spaces+"\n" : spaces+parts[0]);
  for (let i=0; i<images; i++) {
    req.write(prefix);
    const chunk = buffers[i%buffers.length];
    for (let n=length-prefix.length; n>0; n-=chunk.length) {
      if (!req.write(chunk.subarray(0,Math.min(n,chunk.length)))) await once(req,"drain");
    }
    if (!split) req.write(parts[i+1]);
  }
  req.end();
  const [res] = await response;
  res.resume();
  assert.equal(res.statusCode,200);
}

/** 每个样本在全新的服务进程运行，单独统计接收、校验与写盘。 */
async function measure(size,images,split) {
  const root = path.resolve(os.tmpdir()), dir = fs.mkdtempSync(path.join(root,"figmabridge-receive-"));
  process.env.FIGMABRIDGE_DATA_DIR = dir;
  const bridge = new Bridge({port:0,token:randomUUID()});
  let sender;
  try {
    await bridge.start("bench");
    const base = "http://127.0.0.1:"+bridge.port+"/plugin/";
    const headers = {Authorization:"Bearer "+bridge.token};
    const registration = await fetch(base+"register",{method:"POST",headers,body:JSON.stringify({clientId,fileKey:"demo-source"})});
    const {maxBodyBytes,assetTransfer} = await registration.json();
    assert.equal(maxBodyBytes,256*MiB);
    assert.equal(assetTransfer,ASSET_TRANSFER);
    const client = bridge.requirePlugin(clientId);
    async function request(signal) {
      const pending = bridge.sendPluginCommand(client,{type:"export-screen"},60000,signal);
      pending.catch(()=>{});
      const poll = await fetch(base+"poll?clientId="+clientId+"&wait=1000",{headers});
      const {command:{requestId}} = await poll.json();
      return {pending,requestId,url:base+"result?clientId="+clientId+"&requestId="+requestId};
    }

    // 先检查上限多一个字节及发送中断，再在同一会话尝试完整交付。
    const over = await request();
    const tooLarge = http.request(over.url,{method:"POST",headers:{...headers,
      "Content-Type":contentType(split),"Content-Length":maxBodyBytes+1}});
    const refusal = once(tooLarge,"response");
    tooLarge.flushHeaders();
    const [res] = await refusal;
    res.resume();
    tooLarge.destroy();
    assert.equal(res.statusCode,413);
    await assert.rejects(over.pending,/exceeds/);
    const controller = new AbortController(), partial = await request(controller.signal);
    const upload = http.request(partial.url,{method:"POST",headers:{...headers,"Content-Type":contentType(split)}});
    const interrupted = once(upload,"response"), arrived = once(bridge.server,"request");
    upload.write('{"clientId":"bench"');
    await arrived;
    controller.abort();
    await assert.rejects(partial.pending,/cancelled/);
    const [stop] = await interrupted;
    stop.resume();
    upload.destroy();
    assert.equal(stop.statusCode,409);
    assert.ok(!fs.existsSync(bridge.defaultOutboxDir));

    const {pending,requestId,url} = await request();
    sender = fork(file,["send"],{execArgv:[]});
    const exit = once(sender,"exit");
    await once(sender,"message");
    global.gc();
    const rss = process.resourceUsage().maxRSS, start = performance.now();
    sender.send({url,headers,requestId,bytes:size*MiB,images,split});
    const result = await pending;
    const received = performance.now(), peakMiB = (process.resourceUsage().maxRSS-rss)/1024;
    const pkg = validateDesign(result.package);
    assert.equal(pkg.assets.length,images);
    const validated = performance.now();
    const saved = await bridge.writePackageFile(pkg,{nodeId:pkg.source.nodeId});
    const written = performance.now();
    // 统计到正式文件发布，确认省下的整图分配没有推迟到校验或写盘时。
    const deliveryPeakMiB = (process.resourceUsage().maxRSS-rss)/1024;
    assert.equal((await exit)[0],0);
    assert.equal(fs.statSync(saved.filePath).size,saved.bytes);
    const digest = createHash("sha256");
    for await (const chunk of fs.createReadStream(saved.filePath)) digest.update(chunk);
    return {receiveMs:received-start,validateMs:validated-received,writeMs:written-validated,peakMiB,deliveryPeakMiB,
      digest:digest.digest("hex")};
  } finally {
    if (sender?.exitCode===null) sender.kill();
    bridge.stop();
    if (path.dirname(dir)===root && path.basename(dir).startsWith("figmabridge-receive-"))
      fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
  }
}

if (process.argv[2]==="send") {
  process.send("ready");
  const [options] = await once(process,"message");
  process.disconnect();
  await send(options);
} else if (process.argv[2]==="sample") {
  const [, , , size, images, mode] = process.argv;
  console.log(JSON.stringify(await measure(Number(size),Number(images),mode==="split")));
} else {
  const rows = [];
  // 仅在子进程中使用默认上限，不改动用户配置或常驻服务。
  const env = {...process.env};
  delete env.FIGMABRIDGE_MAX_BODY_MB;
  for (const size of process.argv.includes("--full") ? [32,256] : [32]) {
    for (const images of [1,128]) {
      let expected;
      for (const mode of ["json","split"]) {
        const samples = Array.from({length:3},()=>JSON.parse(execFileSync(process.execPath,
          ["--expose-gc",file,"sample",String(size),String(images),mode],{env,encoding:"utf8",timeout:90000})));
        expected ??= samples[0].digest;
        assert.ok(samples.every(s=>s.digest===expected),"Different package bytes");
        const median = key=>Number(samples.map(s=>s[key]).sort((a,b)=>a-b)[1].toFixed(1));
        rows.push({sizeMiB:size,images,mode,receiveMs:median("receiveMs"),validateMs:median("validateMs"),
          writeMs:median("writeMs"),receivePeakIncreaseMiB:median("peakMiB"),deliveryPeakIncreaseMiB:median("deliveryPeakMiB")});
      }
    }
  }
  console.table(rows);
}
