import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {pluginFiles} from "../scripts/plugin-source.js";
import {writePluginFiles} from "../scripts/plugin-output.js";
import {BUILD_VERSION} from "../src/build-info.js";
import {inspectInstallation,summarizeService} from "../src/doctor.js";

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"bridge install "));
  const env={...process.env,FIGMABRIDGE_DATA_DIR:path.join(dir,"data"),FIGMABRIDGE_PORT:"0"};
  const run=(action,options={})=>spawnSync(process.execPath,["src/cli.js",action],
    {env:{...env,...options},encoding:"utf8",windowsHide:true,timeout:15000});
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  return {dir,env,run};
}

test("doctor identifies missing or changed outputs without repairing them",t=>{
  const {dir}=fixture(t);
  const dist=path.join(dir,"dist");
  const pkg=path.join(dir,"node_modules","example");
  const write=(file,data)=>fs.writeFileSync(path.join(dir,file),JSON.stringify(data));
  write("package.json",{dependencies:{example:"1.2.3"}});
  assert.deepEqual(inspectInstallation(dir),{plugin:{missing:["code.js","ui.html","manifest.json"],changed:[]},dependencies:["example"]});
  assert.equal(fs.existsSync(dist),false);
  fs.mkdirSync(pkg,{recursive:true});
  write("node_modules/example/package.json",{version:"1.1.0"});
  writePluginFiles(dist,pluginFiles);
  fs.writeFileSync(path.join(dist,"ui.html"),"old panel");
  assert.deepEqual(inspectInstallation(dir),{plugin:{missing:[],changed:["ui.html"]},dependencies:["example"]});
  assert.equal(fs.readFileSync(path.join(dist,"ui.html"),"utf8"),"old panel");
  write("node_modules/example/package.json",{version:"1.2.3"});
  writePluginFiles(dist,pluginFiles);
  assert.deepEqual(inspectInstallation(dir),{plugin:{missing:[],changed:[]},dependencies:[]});
});

test("offline check and broken records never create a service, pairing or output",t=>{
  const {env,run}=fixture(t);
  const dir=env.FIGMABRIDGE_DATA_DIR;
  const offline=run("doctor");
  assert.equal(offline.status,0);
  assert.equal(JSON.parse(offline.stdout).service.state,"offline");
  assert.equal(JSON.parse(offline.stdout).desktop.state,"custom-port");
  assert.equal(JSON.parse(run("doctor",{FIGMABRIDGE_PORT:"45814"}).stdout).desktop.state,"offline");
  assert.equal(fs.existsSync(dir),false);
  assert.equal(JSON.parse(run("doctor",{FIGMABRIDGE_PORT:"-1"}).stdout).issues[0].code,"invalid-port");
  fs.mkdirSync(dir);
  const info=path.join(dir,"bridge.json");
  for (const record of ['{"token":"ignored"',JSON.stringify({ipc:"0".repeat(48),token:"ignored"})]) {
    fs.writeFileSync(info,record);
    const result=run("doctor");
    assert.equal(result.status,1);
    assert.equal(JSON.parse(result.stdout).service.state,"stale");
    assert.ok(!result.stdout.includes("ignored"));
    assert.deepEqual(fs.readdirSync(dir),["bridge.json"]);
    assert.equal(fs.readFileSync(info,"utf8"),record);
  }
});

test("legacy status hides client details and excludes stale windows",()=>{
  const bridge={version:"0.1.0",port:45814,sessions:2,dataDir:"private"};
  const figmaClients=[{connected:true,fileName:"private",pluginVersion:"0.1.0"},
    {connected:false,fileKey:"private",pluginVersion:BUILD_VERSION},{connected:true,pluginVersion:""}];
  assert.deepEqual(summarizeService({bridge,figmaClients,pendingCommands:3}),
    {state:"online",version:"0.1.0",port:45814,sessions:2,pendingCommands:3,plugins:{matching:0,different:1,unknown:1}});
});

test("diagnose a live service and refuse silent build or port reuse", {timeout:40000},async t=>{
  const {env,run}=fixture(t);
  const client=new Client({name:"upgrade-check",version:"1"});
  const record=path.join(env.FIGMABRIDGE_DATA_DIR,"bridge.json");
  // 在独立目录启动真实服务，用客户端保持活动，不依赖自动退出计时。
  try {
    const server=JSON.parse(run("config").stdout).mcpServers.figmabridge;
    await client.connect(new StdioClientTransport({...server,env,stderr:"pipe"}));
    assert.equal(client.getServerVersion().version,BUILD_VERSION);
    const info=JSON.parse(fs.readFileSync(record,"utf8"));
    const post=async (action,version)=>{
      const res=await fetch("http://127.0.0.1:"+info.port+"/plugin/"+action,{method:"POST",
        headers:{authorization:"Bearer "+info.token},body:JSON.stringify({clientId:"id-private",
          fileKey:"key-private",fileName:"demo-private",pluginVersion:version})});
      assert.equal(res.status,200);
    };
    const doctor=(ok=true,options)=>{
      const check=run("doctor",options);
      assert.equal(check.status,ok?0:1);
      for (const value of [info.ipc,info.token,"-private",env.FIGMABRIDGE_DATA_DIR]) {
        assert.ok(!(check.stdout+check.stderr).includes(value),"unexpected private output");
      }
      return JSON.parse(check.stdout);
    };
    await post("register","0.1.0");
    assert.equal(doctor(false).issues[0].code,"desktop-build");
    await post("disconnect");
    assert.equal(doctor().service.plugins.different,0);
    await post("register",BUILD_VERSION);
    const report=doctor();
    assert.equal(report.service.sessions,1);
    assert.equal(report.service.plugins.matching,1);
    assert.equal(report.service.version,BUILD_VERSION);
    const wrongPort={FIGMABRIDGE_PORT:String(info.port===45815?45816:45815)};
    assert.equal(doctor(false,wrongPort).issues[0].code,"port-mismatch");
    assert.match(run("start",wrongPort).stderr,/another port/);
    assert.equal(JSON.parse(fs.readFileSync(record)).pid,info.pid);
    // 模拟上一构建留下的活动记录，启动失败时不能覆盖它或打断现有会话。
    fs.writeFileSync(record,JSON.stringify({...info,version:"0.1.0"}));
    assert.equal(doctor(false).issues[0].code,"service-build");
    assert.match(run("start").stderr,/Bridge version differs/);
    assert.match(run("stop").stderr,/Service in use/);
    assert.equal(JSON.parse(fs.readFileSync(record)).version,"0.1.0");
    assert.ok((await client.listTools()).tools.some(tool=>tool.name==="figma_status"));
    await post("disconnect");
  } finally {
    await client.close();
    if (fs.existsSync(record)) {
      const stop=run("stop");
      if (stop.status!==0) assert.ok(!fs.existsSync(record) && stop.stderr.includes("offline"));
    }
  }
});
