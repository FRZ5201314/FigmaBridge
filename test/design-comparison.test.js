import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { compareDesigns } from "../src/design-comparison.js";
import { readDesignFile } from "../src/design-files.js";
import { designRevisions } from "../scripts/change-fixture.js";

test("same design ignores timestamps, object property order and asset array order across all contract examples",()=>{
  for(const filename of fs.readdirSync("examples").filter(f=>f.endsWith(".figdesign.json"))) {
    const before=readDesignFile(path.join("examples",filename)), after=structuredClone(before);
    after.exportedAt="later";
    after.assets.reverse();
    after.nodes=after.nodes.map(n=>Object.fromEntries(Object.entries(n).reverse()));
    const report=compareDesigns(before,after);
    assert.equal(report.unchanged,true,filename);
    assert.equal(report.total,0);
    assert.equal(report.assets.neededBytes,0);
    assert.equal(report.assets.reused,report.assets.unique);
    assert.equal(report.nodes.unchanged,before.nodes.length);
  }
});

test("paginates changed IDs with exact kinds and byte counts, without leaking text, names or PNG data",()=>{
  const {before,after}=designRevisions();
  const pages=[0,2,4].map(offset=>compareDesigns(before,after,{offset,limit:2}));
  assert.deepEqual(pages.map(p=>p.nextOffset),[2,4,null]);
  assert.deepEqual(pages.flatMap(p=>p.changes),[
    {nodeId:"1:2",kinds:["text"]},{nodeId:"1:3",kinds:["image"]},
    {nodeId:"1:4",kinds:["moved"]},{nodeId:"1:7",kinds:["added"]},{nodeId:"1:6",kinds:["removed"]}]);
  assert.equal(pages[1].total,5);
  assert.deepEqual(pages[0].nodes,{before:6,after:6,unchanged:2,modified:3,removed:1,added:1});
  assert.doesNotMatch(JSON.stringify(pages),/Old title|New title|Item |iVBOR/);
  const assets=pages[0].assets;
  assert.equal(assets.unique,2);
  assert.equal(assets.duplicates,3);
  assert.equal(assets.reused,1);
  assert.equal(assets.needed,1);
  assert.equal(assets.neededBytes,Buffer.from(after.assets[1].dataBase64,"base64").length);
  assert.equal(assets.afterBytes,assets.neededBytes+assets.reusedBytes+assets.duplicateBytes);
});

test("moving a group or inserting a child does not report its entire subtree as moved or reordered",()=>{
  const {before}=designRevisions(), parent=before.nodes[2];
  for (const n of before.nodes.slice(3)) n.parentId=parent.id;
  const after=structuredClone(before);
  for(const n of after.nodes.slice(2)) n.bounds.x+=4;
  for(const l of after.design.layers.slice(1)) {
    for(const box of [l.layoutBounds,l.bounds,l.exportBounds]) box.x+=4;
    l.siblingIndex++;
  }
  after.nodes.splice(3,0,{...after.nodes[3],id:"7:1"});
  const result=compareDesigns(before,after);
  assert.deepEqual(result.changes,[{nodeId:parent.id,kinds:["moved"]},{nodeId:"7:1",kinds:["added"]}]);
  after.nodes[4].parentId=before.source.nodeId;
  assert.ok(compareDesigns(before,after).changes.find(r=>r.nodeId===after.nodes[4].id).kinds.includes("reparented"));
});

test("relative reordering reports a minimal explanation and distinguishes a changed interaction state",()=>{
  const {before}=designRevisions();
  const ui={role:"button",stateImage:before.assets[2].path};
  before.design.layers[1].ui=ui;
  const after=structuredClone(before);
  after.nodes.push(after.nodes.splice(1,1)[0]);
  after.design.layers.push(after.design.layers.shift());
  const {after:revision}=designRevisions();
  after.assets[2].dataBase64=revision.assets[1].dataBase64;
  const changed=compareDesigns(before,after);
  assert.equal(changed.counts.reordered,1);
  assert.deepEqual(changed.changes.find(c=>c.nodeId==="1:2").kinds,["reordered"]);
  assert.deepEqual(changed.changes.find(c=>c.nodeId==="1:3").kinds,["stateImage"]);
  assert.deepEqual(changed.changes.find(c=>c.nodeId==="1:4").kinds,["image"]);
});

test("metadata and reference changes have separate scopes",()=>{
  const {before,after:variant}=designRevisions();
  before.prototype={reactions:[]};
  const after=structuredClone(before);
  after.prototype={reactions:[{nodeId:before.source.nodeId,trigger:null,actions:[]}]};
  after.design.referenceImage="reference.png";
  after.assets.push({...variant.assets[1],path:"reference.png"});
  const report=compareDesigns(before,after);
  assert.deepEqual(report.packageChanges,["reference","assets"]);
  assert.deepEqual(report.changes,[{nodeId:before.source.nodeId,kinds:["prototype"]}]);
  delete after.prototype;
  const global=compareDesigns(before,after);
  assert.equal(global.unchanged,false);
  assert.equal(global.total,0);
  assert.deepEqual(global.missingMetadata,["prototype"]);
});

test("an image fill replacement inside an unsliced subtree is localized even without a node PNG",()=>{
  const {before}=designRevisions();
  const n={...before.nodes[2],id:"inside",parentId:"1:3",fills:[{type:"IMAGE",imageHash:"old"}]};
  before.nodes.push(n);
  const after=structuredClone(before);
  after.nodes.at(-1).fills[0].imageHash="new";
  after.design.imageScale=1;
  const r=compareDesigns(before,after);
  assert.equal(r.scaleChanged,true);
  assert.deepEqual(r.changes,[{nodeId:n.id,kinds:["fills","imageFill"]}]);
});

test("ten thousand nodes use stable pagination and a single relative order change",()=>{
  const {before}=designRevisions();
  while (before.nodes.length<10000) before.nodes.push({...before.nodes[2],id:"long-"+before.nodes.length});
  const after=structuredClone(before);
  after.nodes.splice(8,0,after.nodes.pop());
  assert.deepEqual(compareDesigns(before,after).changes,[{nodeId:"long-9999",kinds:["reordered"]}]);
  for (const n of after.nodes) n.name+=" suffix";
  const r=compareDesigns(before,after,{offset:9997,limit:10});
  assert.equal(r.changes.length,3);
  assert.equal(r.total,10000);
  assert.equal(r.nextOffset,null);
});

test("rejects wrong sources, malformed assets and invalid ranges",()=>{
  const {before,after}=designRevisions();
  for (const key of ["documentId","pageId","nodeId"]) {
    const x=structuredClone(after);
    x.source[key]="foreign";
    if(key==="nodeId") {
      x.nodes[0].id=x.design.selectedNodeId=x.source.nodeId;
      for(const node of x.nodes.slice(1)) node.parentId=x.source.nodeId;
    }
    assert.throws(()=>compareDesigns(before,x),/sources differ/);
  }
  for (const opts of [{offset:-1},{limit:0},{limit:501},{limit:NaN}])
    assert.throws(()=>compareDesigns(before,after,opts),/limit/);
  after.assets[0].dataBase64="iVBORw0KGgo=";
  assert.throws(()=>compareDesigns(before,after),/incomplete PNG/);
});

test("offline CLI compares local packages while outbox reads reject hard links and directory junctions",t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"figmabridge-diff-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const outbox=path.join(root,"outbox");
  const dir=path.join(outbox,"00000000-0000-0000-0000-000000000000");
  const outside=path.join(root,"offline");
  fs.mkdirSync(dir,{recursive:true});
  fs.mkdirSync(outside);
  const a=path.join(dir,"first.figdesign.json"), b=path.join(outside,"after.figdesign.json");
  const {before,after}=designRevisions();
  fs.writeFileSync(a,JSON.stringify(before));fs.writeFileSync(b,JSON.stringify(after));
  assert.deepEqual(readDesignFile(a,{outbox}),before);
  assert.throws(()=>readDesignFile(b,{outbox}),/export tool/);
  assert.throws(()=>readDesignFile(a,{outbox,maxBytes:10}),/limit/);
  const data=execFileSync(process.execPath,["src/cli.js","compare",a,b,"2","2"]);
  assert.deepEqual(JSON.parse(data),compareDesigns(before,after,{offset:2,limit:2}));
  const junction=path.join(outbox,"00000000-0000-0000-0000-000000000001");
  fs.symlinkSync(outside,junction,"junction");
  assert.throws(()=>readDesignFile(path.join(junction,path.basename(b)),{outbox}),/export tool/);
  const link=path.join(dir,"more.figdesign.json");
  fs.linkSync(b,link);
  assert.throws(()=>readDesignFile(link,{outbox}),/export tool/);
});
