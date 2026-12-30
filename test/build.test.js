import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { writePluginFiles } from "../scripts/plugin-output.js";
import { BUILD_VERSION, buildVersion } from "../src/build-info.js";

test("runtime build identifies the same sources across checkouts and changes with either side",()=>{
  const read=file=>fs.readFileSync(new URL("../"+file,import.meta.url),"utf8");
  const version=JSON.parse(read("package.json")).version;
  assert.ok(BUILD_VERSION.startsWith(version+"+"));
  assert.equal(buildVersion(file=>read(file).replace(/\r?\n/g,"\r\n")),BUILD_VERSION);
  assert.equal(buildVersion(file=>read(file).replace(/\r\n/g,"\n")),BUILD_VERSION);
  for (const changed of ["src/server.js","plugin/src/commands.js","plugin/ui.html","scripts/plugin-source.js","package-lock.json"]) {
    assert.notEqual(buildVersion(file=>read(file)+(changed===file?" ":"")),BUILD_VERSION);
  }
  assert.ok(read("dist/code.js").startsWith("var PLUGIN_VERSION = "+JSON.stringify(BUILD_VERSION)+";"));
});

// 使用独立输出目录，避免测试期间改写桌面端正在使用的开发插件。
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"figmabridge-build-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  const data={code:"const version=1;",ui:"<script>let message='测试';</script>",
    manifest:JSON.stringify({name:"Example",main:"code.js",ui:"ui.html"})};
  const build=changes=>writePluginFiles(dir,{...data,...changes});
  const file=name=>path.join(dir,name);
  const read=name=>fs.readFileSync(file(name),"utf8");
  build();
  // 固定旧时间戳，不依赖磁盘时间分辨率或两次构建间的延迟。
  const date=new Date("2020-01-01T00:00:00Z");
  const mark=name=>fs.utimesSync(file(name),date,date);
  fs.readdirSync(dir).forEach(mark);
  const unchanged=name=>fs.statSync(file(name)).mtimeMs===date.getTime();
  return {build,dir,data,file,read,mark,unchanged};
}

test("rebuilding preserves untouched files, restores missing entries and publishes actual manifest changes",t=>{
  const {build,data,file,read,mark,unchanged}=fixture(t);
  build();
  assert.ok(["code.js","ui.html","manifest.json"].every(unchanged));
  const ui="<script>let message='界面已更新';</script>";
  build({ui});
  assert.ok(unchanged("code.js") && unchanged("manifest.json"));
  assert.equal(read("ui.html"),ui);
  mark("ui.html");
  const code="const version=2;";
  build({code,ui});
  assert.ok(!unchanged("code.js") && unchanged("ui.html") && unchanged("manifest.json"));
  assert.equal(read("code.js"),code);
  fs.unlinkSync(file("ui.html"));
  build({code});
  assert.equal(read("ui.html"),data.ui);
  assert.ok(unchanged("manifest.json"));
  const manifest=data.manifest.replace("Example","新名称");
  build({code,manifest});
  assert.equal(read("manifest.json"),manifest);
});

test("invalid plugin sources leave all previous outputs untouched",t=>{
  const {build,dir,unchanged}=fixture(t);
  for (const invalid of [{code:"{"},{ui:"<script>const</script>"},{ui:"<script>"},{manifest:"{"},{manifest:"{}"}]) {
    assert.throws(()=>build({code:"let changed=true;",...invalid}));
    assert.deepEqual(fs.readdirSync(dir).sort(),["code.js","manifest.json","ui.html"]);
    assert.ok(["code.js","ui.html","manifest.json"].every(unchanged));
  }
});
