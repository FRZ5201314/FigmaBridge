import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import {once} from "node:events";
import {randomUUID} from "node:crypto";
import {ASSET_TRANSFER,assetTransferHeader,assetTransferParts} from "../src/package-json.js";
import {assetChunks} from "../src/asset-chunks.js";
import {AssetReceiver} from "../src/asset-receiver.js";

// 在测试进程使用隔离端口和 8 MiB 上限，覆盖整个 HTTP 读入、失败回执及重新注册流程。
test("interrupted and oversized transfers reject only their delivered request and permit a fresh export",
  {timeout:20000},async t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"figmabridge-transfer-"));
    process.env.FIGMABRIDGE_DATA_DIR=dir;
    process.env.FIGMABRIDGE_MAX_BODY_MB="8";
    const {Bridge}=await import("../src/bridge.js");
    const bridge=new Bridge({port:0,token:randomUUID()});
    t.after(()=>{bridge.stop();fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});});
    await bridge.start("test");
    const base="http://127.0.0.1:"+bridge.port+"/plugin/";
    const clientId="session", headers={Authorization:"Bearer "+bridge.token};
    const post=(url,data)=>fetch(base+url,{method:"POST",headers,body:JSON.stringify(data)});
    const register=async fileKey=>{
      const response=await post("register",{clientId,fileKey});
      const registration=await response.json();
      assert.equal(registration.maxBodyBytes,8*1024*1024);
      assert.equal(registration.assetTransfer,ASSET_TRANSFER);
      return bridge.requirePlugin(clientId);
    };
    let client=await register("first");
    async function pollCommand(type){
      const poll=await fetch(base+"poll?clientId="+clientId+"&wait=1500",{headers});
      assert.equal(poll.status,200,type);
      const {command}=await poll.json();
      assert.equal(command.type,type);
      return command;
    }
    async function delivered(signal,timeout=5000){
      const pending=bridge.sendPluginCommand(client,{type:"export-screen"},timeout,signal);
      // 提前注册拒绝处理，避免进程在 fetch 返回前报告未处理异常。
      pending.catch(()=>{});
      const {requestId}=await pollCommand("export-screen");
      return {pending,requestId,url:"result?clientId="+clientId+"&requestId="+requestId};
    }
    // 故意不结束 HTTP 请求体，服务必须能在上传方继续发送之前响应。
    async function slowUpload(url,auth=headers,first='{"clientId":"session","result":"') {
      const req=http.request(base+url,{method:"POST",headers:auth});
      req.on("error",()=>{});
      const received=once(bridge.server,"request");
      const reply=once(req,"response",{signal:AbortSignal.timeout(2500)}).then(([res])=>{
        res.resume();
        return res.statusCode;
      });
      req.write(first);
      req.write(Buffer.alloc(1024*1024,65));
      await received;
      return {req,reply};
    }
    await t.test("split uploads require a delivered export, support cancellation and recover after invalid bytes",async()=>{
      const auth={...headers,"Content-Type":ASSET_TRANSFER};
      const upload=(job,body,credentials=auth)=>fetch(base+job.url,{method:"POST",headers:credentials,body});
      const envelope=job=>({clientId,requestId:job.requestId,ok:true,result:{
        package:{name:"页面🌟",assets:[{dataBase64:"A".repeat(2*1024*1024)}]}}});
      const ctrl=new AbortController(),active=await delivered(ctrl.signal);
      assert.equal((await upload(active,"bad",{"Content-Type":ASSET_TRANSFER})).status,401);
      assert.equal((await upload({url:"result"},"bad")).status,401);
      const slow=await slowUpload(active.url,auth,await assetTransferHeader(envelope(active)).text());
      try {
        ctrl.abort();
        await assert.rejects(active.pending,/cancelled/);
        assert.equal(await slow.reply,409);
      } finally { slow.req.destroy(); }
      const pages=bridge.sendPluginCommand(client,{type:"list-pages"},5000);
      const {requestId}=await pollCommand("list-pages");
      assert.equal((await upload({url:"result?clientId="+clientId+"&requestId="+requestId},"bad")).status,409);
      await post("result",{clientId,requestId,result:"pages"});
      assert.equal(await pages,"pages");
      for (const [length,body,status] of [[4,"AAA",400],[4,"A?AA",400],[8*1024*1024,"",413]]) {
        const job=await delivered(),data=envelope(job);
        data.result.package.assets[0].dataBase64=length;
        assert.equal((await upload(job,JSON.stringify(data)+"\n"+body)).status,status);
        await assert.rejects(job.pending,/Invalid|exceeds/);
        assert.equal(bridge.pending.size,0);
      }
      const retry=await delivered(),data=envelope(retry);
      const body=new Blob([assetTransferHeader(data),...assetTransferParts(data.result.package)]);
      assert.equal((await upload(retry,body)).status,200);
      assert.deepEqual(await retry.pending,data.result);
      assert.equal((await upload(retry,"late")).status,409);
      assert.ok(!fs.existsSync(bridge.defaultOutboxDir));
    });
    await t.test("cancel, timeout and changing files stop buffering a slow upload and unblock retry",async()=>{
      for (const reason of ["cancel","timeout","switch"]) {
        const controller=new AbortController();
        const job=await delivered(controller.signal,reason==="timeout"?350:5000);
        const slow=await slowUpload(job.url);
        try {
          const failed=assert.rejects(job.pending,reason==="switch"?/after delivery/:reason==="timeout"?/Timed out/:/cancelled/);
          if (reason==="cancel") controller.abort();
          if (reason==="switch") client=await register("changed");
          await failed;
          assert.equal(await slow.reply,409,reason);
          assert.equal(slow.req.writableEnded,false);
          assert.equal(bridge.pending.size,0);
          assert.ok(!client.stopping);
          const retry=await delivered();
          assert.equal((await post(retry.url,{clientId,requestId:retry.requestId,result:"fresh"})).status,200);
          assert.equal(await retry.pending,"fresh");
          assert.ok(!fs.existsSync(bridge.defaultOutboxDir));
        } finally { slow.req.destroy(); }
      }
    });

    await t.test("a panel stop releases pending uploads but cannot retract an accepted result",async()=>{
      const stop=job=>post(job.url,{clientId,requestId:job.requestId,ok:false,error:"Upload stopped."});
      const complete=job=>post(job.url,{clientId,requestId:job.requestId,ok:true,result:"accepted"});
      // 请求可能尚未抵达服务，也可能仍在读取体积较大的设计包。
      for (const started of [false,true]) {
        const job=await delivered();
        const slow=started && await slowUpload(job.url);
        try {
          assert.equal((await stop(job)).status,200);
          await assert.rejects(job.pending,/Upload stopped/);
          if (slow) assert.equal(await slow.reply,409);
          assert.equal((await complete(job)).status,409);
          assert.equal(bridge.pending.size,0);
        } finally { if (slow) slow.req.destroy(); }
      }
      const retry=await delivered();
      assert.equal((await complete(retry)).status,200);
      assert.equal((await stop(retry)).status,409);
      assert.equal(await retry.pending,"accepted");
    });

    await t.test("a wrong client or duplicate slow response cannot displace the valid result",async()=>{
      const job=await delivered();
      // 任务号本身不构成授权，未认证的坏包不能提前结束真实请求。
      const invalid=await fetch(base+job.url,{method:"POST",headers:{Authorization:"Bearer invalid"},body:"{"});
      assert.equal(invalid.status,400);
      assert.equal(bridge.pending.get(job.requestId).uploads,undefined);
      const wrong=await slowUpload(job.url.replace("clientId=session","clientId=wrong"));
      try {
        assert.equal(await wrong.reply,409);
        assert.ok(bridge.pending.has(job.requestId));
      } finally { wrong.req.destroy(); }
      const duplicate=await slowUpload(job.url);
      try {
        assert.equal((await post(job.url,{clientId,requestId:job.requestId,result:"winner"})).status,200);
        assert.equal(await job.pending,"winner");
        assert.equal(await duplicate.reply,409);
      } finally { duplicate.req.destroy(); }
      const late=await slowUpload(job.url);
      try { assert.equal(await late.reply,409); }
      finally { late.req.destroy(); }
      // 旧插件仍可只在 JSON 请求体中提供令牌及会话信息。
      const old=await delivered();
      const response=await fetch(base+"result",{method:"POST",body:JSON.stringify({
        clientId,token:bridge.token,requestId:old.requestId,result:"legacy"})});
      assert.equal(response.status,200);
      assert.equal(await old.pending,"legacy");
    });

    await t.test("cancelled requests never leave the queue or cancel their predecessor",async()=>{
      const aborted=new AbortController();
      aborted.abort();
      await assert.rejects(bridge.sendPluginCommand(client,{type:"list-pages"},5000,aborted.signal),/abort/i);
      const beforePoll=new AbortController();
      const queued=bridge.sendPluginCommand(client,{type:"export-screen"},5000,beforePoll.signal);
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(client.queue.length,1);
      beforePoll.abort();
      await assert.rejects(queued,/cancelled/);
      assert.equal(client.queue.length,0);
      assert.equal(bridge.pending.size,0);
      const active=await delivered();
      const behind=new AbortController();
      const waiting=bridge.sendPluginCommand(client,{type:"list-pages"},5000,behind.signal);
      behind.abort();
      await assert.rejects(waiting,/cancelled/);
      assert.equal(bridge.pending.size,1);
      assert.ok(bridge.pending.has(active.requestId));
      assert.equal((await post(active.url,{clientId,requestId:active.requestId,result:{ok:true}})).status,200);
      assert.deepEqual(await active.pending,{ok:true});
      await client.lock;
      assert.equal(client.queue.length,0);
    });
    await t.test("in-flight cancel bypasses the lock and stale success cannot race a retry",async()=>{
      const controller=new AbortController();
      const active=await delivered(controller.signal);
      // 保持插件长轮询，取消消息需要越过当前渲染任务，重试则要等清理结束。
      const arrived=once(bridge.server,"request");
      const stop=pollCommand("cancel-export");
      await arrived;
      controller.abort();
      await assert.rejects(active.pending,/cancelled/);
      assert.equal((await stop).payload.requestId,active.requestId);
      const next=bridge.sendPluginCommand(client,{type:"list-pages"},5000);
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(client.queue.length,0);
      assert.equal(bridge.pending.size,0);
      assert.equal((await post("result",{clientId:"wrong",requestId:active.requestId,ok:false})).status,409);
      assert.equal(client.stopping.requestId,active.requestId);
      assert.equal((await post(active.url,{clientId,requestId:active.requestId,ok:true,result:{}})).status,409);
      const retry=await pollCommand("list-pages");
      assert.equal((await post(active.url,{clientId,requestId:active.requestId,ok:false})).status,409);
      assert.equal((await post("result",{clientId,requestId:retry.requestId,result:"fresh"})).status,200);
      assert.equal(await next,"fresh");
      assert.equal(client.stopping,null);
    });
    await t.test("a late reply before polling removes the stop message and a disconnect clears cleanup",async()=>{
      const early=new AbortController();
      const first=await delivered(early.signal);
      early.abort();
      await assert.rejects(first.pending,/cancelled/);
      assert.equal(client.queue[0].type,"cancel-export");
      assert.equal((await post(first.url,{clientId,requestId:first.requestId,ok:true})).status,409);
      assert.equal(client.queue.length,0);
      const leaving=new AbortController();
      const second=await delivered(leaving.signal);
      leaving.abort();
      await assert.rejects(second.pending,/cancelled/);
      assert.ok(bridge.hasPendingCommand(client));
      await post("disconnect",{clientId});
      assert.equal(client.stopping,null);
      assert.equal(client.queue.length,0);
      client=await register("first");
      assert.equal((await post(second.url,{clientId,requestId:second.requestId,ok:false})).status,409);
    });
    await t.test("timeout notifies the plugin only for delivered exports",async()=>{
      await assert.rejects(bridge.sendPluginCommand(client,{type:"export-screen"},20),/Timed out/);
      assert.equal(client.queue.length,0);
      const slow=await delivered(undefined,250);
      await assert.rejects(slow.pending,/Timed out/);
      assert.equal((await pollCommand("cancel-export")).payload.requestId,slow.requestId);
      assert.equal((await post(slow.url,{clientId,requestId:slow.requestId,ok:false})).status,200);
      assert.equal(bridge.pending.size,0);
      assert.equal(client.stopping,null);
      assert.ok(!fs.existsSync(bridge.defaultOutboxDir));
    });
    const first=await delivered();
    assert.equal((await post("result",{clientId:"other",requestId:first.requestId,ok:true})).status,409);
    assert.equal(bridge.pending.size,1);
    const over=await post(first.url,{clientId,requestId:first.requestId,result:"x".repeat(8*1024*1024)});
    assert.equal(over.status,413);
    await assert.rejects(first.pending,/exceeds/);
    // 没有 Content-Length 的分块传输也必须受相同的实际字节上限约束。
    const streamed=await delivered();
    const large=http.request(base+streamed.url,{method:"POST",headers});
    const reply=once(large,"response");
    for(let i=0;i<9;i++) large.write(Buffer.alloc(1024*1024,32));
    large.end();
    const [response413]=await reply;
    response413.resume();
    assert.equal(response413.statusCode,413);
    await assert.rejects(streamed.pending,/exceeds/);
    const second=await delivered();
    const req=http.request(base+second.url,{method:"POST",headers});
    req.on("error",()=>{});
    const received=once(bridge.server,"request");
    req.write('{"result":"partial');
    await received;
    req.destroy();
    await assert.rejects(second.pending,/interrupted|upload failed/);
    const third=await delivered();
    const waiting=bridge.sendPluginCommand(client,{type:"list-pages"},5000);
    const failures=Promise.all([assert.rejects(third.pending,/after delivery/),assert.rejects(waiting,/session changed/)]);
    client=await register("new-document");
    await failures;
    assert.equal((await post(third.url,{clientId,requestId:third.requestId,result:{}})).status,409);
    assert.equal(bridge.pending.size,0);
    assert.ok(!fs.existsSync(bridge.defaultOutboxDir));
    const interrupted=await delivered();
    await post("disconnect",{clientId});
    await assert.rejects(interrupted.pending,/after delivery/);
    client=await register("new-document");
    const final=await delivered();
    const result={text:"界面".repeat(800000)};
    const start=performance.now();
    const response=await post(final.url,{clientId,requestId:final.requestId,result});
    assert.equal(response.status,200);
    const receivedData=await final.pending;
    const saved=await bridge.writePackageFile(receivedData,{nodeName:"Demo",nodeId:"1:1"});
    assert.equal(saved.bytes,fs.statSync(saved.filePath).size);
    assert.deepEqual(JSON.parse(fs.readFileSync(saved.filePath,"utf8")),result);
    t.diagnostic("Synthetic UTF-8 transfer + write + read: "+saved.bytes+" bytes in "+Math.round(performance.now()-start)+" ms");
    const original=fs.readdirSync(bridge.defaultOutboxDir);
    // 故意让最后的重命名失败，只清理本次半成品，不影响上一次已完成的文件。
    const failure=t.mock.method(fs,"renameSync",()=>{throw new Error("write interrupted");});
    await assert.rejects(bridge.writePackageFile({},{nodeId:"2:1"}),/write interrupted/);
    failure.mock.restore();
    assert.deepEqual(fs.readdirSync(bridge.defaultOutboxDir),original);
    assert.ok(fs.existsSync(saved.filePath));

    await t.test("partial writes, cancellation and serialization failures never publish a package",async t=>{
      const meta={nodeId:"3:1",nodeName:"示例"};
      // 从按图接收器取得真实分片，失败清理和重试都不能隐式展开整图。
      const source={name:"界面🌟",assets:[{dataBase64:"A".repeat(2*1024*1024)}],after:true};
      const reader=new AssetReceiver(8*1024*1024);
      const header=assetTransferHeader({ok:true,result:{package:source}});
      reader.push(Buffer.from(await header.arrayBuffer()));
      for (const piece of assetTransferParts(source)) reader.push(Buffer.from(piece));
      const pkg=reader.finish().result.package;
      for (const reason of ["before","during","last","disk","metadata"]) {
        const controller=new AbortController();
        if (reason==="before") controller.abort();
        let writes=0,closed=false;
        const open=fs.promises.open;
        // 写入真实的临时文件，在首块完成或关闭后精确插入取消，不依赖磁盘速度。
        const hook=t.mock.method(fs.promises,"open",async (name,flags)=>{
          const file=await open(name,flags);
          return {
            async writeFile(data){
              assert.ok(data.length<=256*1024);
              if (reason==="disk" && writes===1) throw new Error("disk full");
              await file.writeFile(data);
              writes++;
              assert.deepEqual(fs.readdirSync(path.dirname(name)),["package.part"]);
              if (reason==="during") controller.abort();
            },
            async close(){
              await file.close();
              closed=true;
              if (reason==="last") controller.abort();
            }
          };
        });
        try {
          const input=reason==="metadata"?{...pkg,extra:1n}:pkg;
          await assert.rejects(bridge.writePackageFile(input,meta,controller.signal),
            reason==="disk"?/disk full/:reason==="metadata"?/BigInt/:/abort/i);
        } finally { hook.mock.restore(); }
        assert.equal(closed,reason!=="before");
        assert.ok(assetChunks(pkg.assets[0]));
        if (reason==="during" || reason==="disk") assert.equal(writes,1);
        if (reason==="last" || reason==="metadata") assert.ok(writes>1);
        assert.deepEqual(fs.readdirSync(bridge.defaultOutboxDir),original);
        assert.ok(fs.existsSync(saved.filePath));
      }
      // 成功重试时让表情跨越 256 KiB 边界，核对真实文件字节和返回的大小。
      const name="A".repeat(262143)+"🌟\n中文";
      for (const input of [name,{...pkg,name}]) {
        const retry=await bridge.writePackageFile(input,meta);
        assert.ok(assetChunks(pkg.assets[0]));
        const expected=Buffer.from(typeof input==="string"?input:JSON.stringify({...source,name}));
        assert.equal(retry.bytes,expected.length);
        assert.ok(fs.readFileSync(retry.filePath).equals(expected));
        assert.deepEqual(fs.readdirSync(path.dirname(retry.filePath)),[path.basename(retry.filePath)]);
      }
    });
  });
