import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { PNG } from "pngjs";
import { createDesignDelta, restoreDesignDelta } from "../src/design-delta.js";
import { imageFingerprint, readDesignFile } from "../src/design-files.js";
import { validateDesign } from "../src/protocol.js";
import { designRevisions } from "../scripts/change-fixture.js";

test("responsive progress example keeps button text, slider bindings and state assets through delivery",()=>{
  const original=readDesignFile("examples/progress.figdesign.json");
  const next=structuredClone(original);
  next.design.layers.find(l=>l.ui.bindingKey==="progress").ui.value=.75;
  const {summary,delta}=createDesignDelta(original,next);
  assert.equal(summary.needed,0);
  const result=restoreDesignDelta(original,delta);
  assert.deepEqual(result,next);
  const byKey=new Map(result.design.layers.map(l=>[l.ui.bindingKey,l]));
  assert.equal(byKey.size,7);
  const progress=byKey.get(byKey.get("percent").ui.percentOf);
  assert.equal(progress.ui.role,"slider");
  assert.equal(progress.anchorX,"STRETCH");
  assert.equal(byKey.get("actionLabel").ui.parentId,byKey.get("action").nodeId);
  // 包内的八张合成图均需实际解码，包含独立的进度填充图。
  for(const layer of byKey.values()){
    for(const name of [layer.image,layer.ui.stateImage].filter(Boolean)){
      const asset=result.assets.find(a=>a.path===name);
      const png=PNG.sync.read(Buffer.from(asset.dataBase64,"base64"));
      assert.deepEqual([png.width,png.height],[layer.textureWidth,layer.textureHeight]);
    }
  }
});

test("delta carries one copy per new PNG, reconstructs exact serialized target and cannot serve as a v1 package",()=>{
  const {before,after}=designRevisions();
  const original=JSON.stringify(before),expected=JSON.stringify(after);
  const {summary,delta}=createDesignDelta(before,after);
  assert.equal(summary.reused,1);
  assert.equal(summary.duplicates,3);
  assert.equal(summary.needed,1);
  assert.equal(summary.bytes,Buffer.byteLength(JSON.stringify(delta)));
  assert.equal(summary.fullBytes,Buffer.byteLength(expected));
  assert.equal(summary.savedBytes,summary.fullBytes-summary.bytes);
  assert.equal(delta.assets.length,1);
  assert.ok(!JSON.stringify(delta).includes(before.assets[0].dataBase64));
  assert.throws(()=>validateDesign(delta));
  assert.throws(()=>validateDesign(delta.next));
  const restored=restoreDesignDelta(before,JSON.parse(JSON.stringify(delta)));
  assert.equal(JSON.stringify(restored),expected);
  assert.equal(JSON.stringify(before),original);
  assert.equal(JSON.stringify(after),expected);
});

test("export timestamp changes need zero images across all examples and can be applied repeatedly to the original base",()=>{
  for(const filename of fs.readdirSync("examples").filter(f=>f.endsWith(".figdesign.json"))) {
    const before=readDesignFile(path.join("examples",filename));
    const after={...before,exportedAt:"new stamp"};
    const {delta,summary}=createDesignDelta(before,after);
    assert.equal(summary.needed,0);
    assert.equal(summary.pngBytes,0);
    assert.equal(delta.assets.length,0);
    for (let i=0;i<2;i++) assert.deepEqual(restoreDesignDelta(before,delta),after);
    assert.throws(()=>restoreDesignDelta(after,delta),/baseline/);
  }
});

test("wrong baseline, altered identities, invalid references and tampered manifests cannot be restored",()=>{
  const {before,after}=designRevisions(), {delta}=createDesignDelta(before,after);
  assert.throws(()=>createDesignDelta(before,{...after,source:{...after.source,pageId:"other"}}),/sources/);
  assert.throws(()=>restoreDesignDelta(after,delta),/baseline/);
  for (const damage of [
    d=>d.version++,d=>d.format="other",d=>d.next.source.pageId="other",d=>d.targetHash="0".repeat(64),
    d=>d.next.nodes[0].name="edited",d=>d.next.nodes[0].parentId="missing",
    d=>d.assets.pop(),d=>d.assets.push({...d.assets[0]}),
    d=>d.assets[0].dataBase64=before.assets[0].dataBase64,d=>d.assets[0].dataBase64="iVBORw0KGgo=",
    d=>d.next.assets[0].dataBase64.sha256="0".repeat(64),d=>d.next.assets[0].path="../out.png",
    d=>d.next.assets[0].dataBase64="unexpected",d=>d.next.assets[0].dataBase64.path="unexpected",
    d=>d.extra="unexpected"
  ]) {
    const changed=structuredClone(delta);damage(changed);
    assert.throws(()=>restoreDesignDelta(before,changed));
  }
  const extra=PNG.sync.write(new PNG({width:3,height:3})).toString("base64");
  const png=value=>({hash:imageFingerprint(value).hash,dataBase64:value});
  const withExtra=row=>({...delta,assets:[...delta.assets,row]});
  assert.throws(()=>restoreDesignDelta(before,withExtra(png(extra))),/Unused/);
  assert.throws(()=>restoreDesignDelta(before,withExtra(png(before.assets[0].dataBase64))),/duplicate/);
});

test("scale of repeated references is bounded before restoring any file",()=>{
  const {before,after}=designRevisions();
  const {delta}=createDesignDelta(before,after);
  assert.throws(()=>createDesignDelta(before,after,{maxBytes:16}),/limit/);
  delta.next.assets=Array.from({length:500},(_,i)=>({...delta.next.assets[0],path:"layers/"+i+".png"}));
  assert.throws(()=>restoreDesignDelta(before,delta,{maxBytes:10000}),/Expanded images/);
});

test("offline handoff of a large shared PNG produces a smaller file, does not overwrite, and leaves no partial result",t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"figmabridge-delta-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const paths=["基线.figdesign.json","新版.figdesign.json","变更.figdelta.json","恢复.figdesign.json","error.figdesign.json"].map(name=>path.join(root,name));
  const [base,revision,delta,restored,foreign]=paths;
  const {before,after}=designRevisions();
  const img=new PNG({width:512,height:256});
  let seed=12;
  for(let i=0;i<img.data.length;i++) {
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    img.data[i]=seed>>>24;
  }
  const png=PNG.sync.write(img).toString("base64");
  for(const pkg of [before,after]) {
    pkg.nodes[0].name="设计🧭".repeat(5000);
    pkg.assets[0].dataBase64=png;
    pkg.assets[2].dataBase64=png;
  }
  fs.writeFileSync(base,JSON.stringify(before));
  fs.writeFileSync(revision,JSON.stringify(after));
  function run(...args) {return JSON.parse(execFileSync(process.execPath,["src/cli.js",...args]));}
  const info=run("delta",base,revision,delta);
  assert.ok(info.savedBytes>1024*1024);
  assert.equal(info.bytes,fs.statSync(delta).size);
  const saved=run("restore",base,delta,restored);
  assert.equal(saved.bytes,info.fullBytes);
  assert.ok(fs.readFileSync(revision).equals(fs.readFileSync(restored)));
  assert.equal(run("compare",revision,restored).unchanged,true);
  assert.equal(run("validate",restored).assets,after.assets.length);
  for(const args of [["restore",revision,delta,foreign],["restore",base,delta,base],["delta",base,revision,revision]]) {
    const result=spawnSync(process.execPath,["src/cli.js",...args]);
    assert.equal(result.status,1);
  }
  assert.equal(fs.readFileSync(base,"utf8"),JSON.stringify(before));
  assert.equal(fs.readFileSync(revision,"utf8"),JSON.stringify(after));
  assert.equal(fs.existsSync(foreign),false);
  assert.ok(!fs.readdirSync(root).some(f=>f.endsWith(".part")));
});
