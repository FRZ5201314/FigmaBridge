import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {validateDesign} from "../src/protocol.js";

const example = JSON.parse(fs.readFileSync(new URL("../examples/sample.figdesign.json",import.meta.url)));
test("prototype targets are scoped to this tree and actions must stay declarative",()=>{
  const doc=JSON.parse(fs.readFileSync(new URL("../examples/styles.figdesign.json",import.meta.url)));
  for(const change of [
    r=>r.nodeId="other",r=>r.trigger.type="",(r,a)=>a.destinationId="1:2",
    (r,a)=>a.targetScope="missing",(r,a)=>a.transition.duration=-1,(r,a)=>a.url="unexpected",
    (r,a)=>a.branches=[],r=>r.actions.push({type:"CONDITIONAL",branches:[{hasCondition:true,actions:{}}]})
  ]) {
    const copy=structuredClone(doc), reaction=copy.prototype.reactions[0];
    change(reaction,reaction.actions[0]);
    assert.throws(()=>validateDesign(copy),/Invalid design/);
  }
});
test("component fields and overrides cannot point to other subtrees",()=>{
  const doc=JSON.parse(fs.readFileSync(new URL("../examples/styles.figdesign.json",import.meta.url)));
  for (const change of [
    (u,d)=>d.properties.push(d.properties[0]),u=>u.definitionId="missing",
    u=>u.properties[1].value="false",u=>u.properties[0].truncated=true,
    u=>u.overrides[0].nodeId="1:1",u=>u.exposedIds.push(u.nodeId),u=>u.omittedOverrides=-1
  ]) {
    const copy=structuredClone(doc);
    change(copy.components.usages[0],copy.components.definitions[0]);
    assert.throws(()=>validateDesign(copy),/Invalid design/);
  }
});
test("optional grid metadata checks count, track size and item coordinates",()=>{
  const doc=JSON.parse(fs.readFileSync(new URL("../examples/styles.figdesign.json",import.meta.url)));
  for (const change of [
    a=>a.gridColumnSizes.pop(),a=>a.gridColumnSizes[0].value=NaN,a=>a.gridRowCount=-1,
    (a,b)=>b.gridColumnSpan=0,(a,b)=>b.minWidth=-1,(a,b)=>b.gridRowAnchorIndex=0.5,
    (a,b)=>b.layoutSizingVertical="UNKNOWN",(a,b)=>b.layoutPositioning="INVALID"
  ]) {
    const copy=structuredClone(doc);
    change(copy.nodes[0].layout,copy.nodes[1].layoutItem);
    assert.throws(()=>validateDesign(copy),/Invalid design/);
  }
});
test("design system validates mode, type, alias, resource and node references",()=>{
  const doc=JSON.parse(fs.readFileSync(new URL("../examples/styles.figdesign.json",import.meta.url)));
  assert.equal(validateDesign(doc).designSystem.styles.length,2);
  for(const change of [
    s=>s.collections[0].defaultModeId="gone",s=>s.collections[0].modes.pop(),
    s=>s.variables.push(s.variables[0]),s=>s.variables[1].valuesByMode.light.id="missing",
    s=>s.variables[0].valuesByMode.light.r=2,s=>s.variables[1].collectionId="missing",
    s=>s.usages[0].nodeId="other",s=>s.styles[0].type="TEXT",s=>s.usages[0].bindings[0].id="other",
    s=>s.usages[0].bindings[0].styleId="other",s=>s.usages[0].bindings[0].value=false,
    s=>s.usages[0].bindings[0].modeId="missing"
  ]){
    const copy=structuredClone(doc);
    change(copy.designSystem);
    assert.throws(()=>validateDesign(copy),/Invalid design/);
  }
});
test("rich text runs must match the original text, declared resources and binding scope",()=>{
  const doc=JSON.parse(fs.readFileSync(new URL("../examples/styles.figdesign.json",import.meta.url)));
  for (const change of [
    u=>u.nodeId="1:1",u=>u.textRunsUnavailable=true,u=>u.textRunsTruncated=true,
    u=>u.textRuns[1].start=0,u=>u.textRuns[1].start=2,u=>u.textRuns[1].end=4,
    u=>{u.textRuns[0].end=2;u.textRuns[1].start=2;},
    u=>u.textRuns[1].hyperlink="private",u=>u.textRuns[1].fontSize=-1,
    u=>u.textRuns[1].fillStyleId="caption",u=>u.textRuns[0].textStyleId="gone",
    u=>u.bindings[0].runIndex=-1,u=>u.bindings[0].runIndex=2,u=>u.bindings[0].styleId="surface"
  ]) {
    const copy=structuredClone(doc);
    change(copy.designSystem.usages[1]);
    assert.throws(()=>validateDesign(copy),/Invalid design/);
  }
});
test("nested groups require direct ancestry, contiguous ranges and no controls",()=>{
  const doc=JSON.parse(fs.readFileSync(new URL("../examples/nested.figdesign.json",import.meta.url)));
  assert.equal(validateDesign(doc).design.layers.length,5);
  for(const change of [
    (l)=>l[2].compositePath.reverse(), (l)=>l[2].compositePath.pop(),
    (l)=>l[2].compositePath.push("1:5"), (l)=>l[0].ui={role:"image"},
    (l)=>l.splice(3,0,l.pop()), (_,n)=>n[4].opacity=0, (_,n)=>n[4].blendMode="UNKNOWN"
  ]){
    const copy=structuredClone(doc);
    change(copy.design.layers,copy.nodes);
    assert.throws(()=>validateDesign(copy),/composite/);
  }
});

test("a mask is a typed source, never an ordinary visible effect or group",()=>{
  const doc=JSON.parse(fs.readFileSync(new URL("../examples/gates.figdesign.json",import.meta.url)));
  assert.equal(validateDesign(doc).design.layers.filter(l=>l.maskType).length,2);
  for (const change of [
    l=>l[3].maskType="UNKNOWN",l=>delete l[3].maskType,l=>l[3].backdrop="capture",
    l=>l[5].blendMode="SCREEN",(_,n)=>n[6].isMask=true,l=>l[0].maskType="ALPHA"
  ]){
    const copy=structuredClone(doc);
    change(copy.design.layers,copy.nodes);
    assert.throws(()=>validateDesign(copy),/composite/);
  }
});

test("neutral document and layer references", () => {
  const valid = validateDesign(example);
  assert.equal(valid.nodes.length,2);
  assert.equal(valid.design.layers.length,1);
  assert.equal(JSON.stringify(valid).includes("unity"),false);
});

test("the isolated glass sample carries a node blend and separate coverage",()=>{
  const doc=JSON.parse(fs.readFileSync(new URL("../examples/effects.figdesign.json",import.meta.url)));
  const layers=validateDesign(doc).design.layers;
  assert.equal(layers[0].backgroundBlur.coverageAlpha,.25);
  assert.equal(layers[1].blendMode,"MULTIPLY");
  assert.equal(doc.nodes[0].opacity,.5);
});

// 所有修改基于同一份跨仓合成样例，避免验证器和消费者各自发明字段。
test("reject mixed versions, invalid graph, bad bounds and broken assets", () => {
  for (const change of [
    p=>p.version++, p=>p.schemaVersion=2, p=>p.manifest={}, p=>p.source.nodeId="other",
    p=>p.nodes[1].parentId="missing", p=>p.nodes[1].id=p.source.nodeId,
    p=>p.design.layers.push(p.design.layers[0]), p=>p.design.layers[0].nodeId="absent",
    p=>p.design.imageScale=Infinity, p=>p.design.rootBounds.width=0, p=>p.design.layers[0].bounds.x=NaN,
    p=>p.design.layers[0].backdrop="unknown",
    p=>p.design.layers[0].blendMode="unspecified",
    p=>Object.assign(p.design.layers[0],{backdrop:"capture",blendMode:"SCREEN"}),
    p=>p.design.layers[0].backgroundBlur={radius:-3},
    p=>p.design.layers[0].backgroundBlur={radius:8,coverageAlpha:1.2},
    p=>Object.assign(p.design.layers[0],{backdrop:"capture",backgroundBlur:{radius:10}}),
    p=>p.assets.push(p.assets[0]), p=>p.assets[0].path="../file.png",
    p=>p.assets[0].dataBase64="not png", p=>p.design.layers[0].image="layers/missing.png"
  ]) {
    const pkg=structuredClone(example);
    change(pkg);
    assert.throws(()=>validateDesign(pkg),/Invalid design/);
  }
});

// 缺省标记保持旧包语义，显式 0 表示要隐藏整组分层图。
test("separate root opacity distinguishes explicit zero from missing", () => {
  const doc=structuredClone(example);
  doc.applyRootOpacity=true;
  assert.throws(()=>validateDesign(doc),/missing root opacity/);
  doc.nodes[0].opacity=0;
  assert.equal(validateDesign(doc).nodes[0].opacity,0);
  doc.applyRootOpacity=false;
  assert.throws(()=>validateDesign(doc),/zero root opacity/);
  doc.nodes[0].opacity=.5;
  doc.nodes[1].opacity=-1;
  assert.throws(()=>validateDesign(doc),/opacity/);
  doc.nodes[1].opacity=1;
  doc.applyRootOpacity=1;
  assert.throws(()=>validateDesign(doc),/alpha mode/);
});
