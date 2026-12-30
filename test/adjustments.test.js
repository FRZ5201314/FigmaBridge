import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import assert from "node:assert/strict";
import { installAdjustments } from "../scripts/adjustment-fixture.js";
import { openUi } from "../scripts/panel-vm.js";

// 真实的插件命令入口，只替代宿主原生对象和沙箱消息队列。
function fixture() {
  const page={id:"0:1",type:"PAGE",name:"Mock page",children:[],selection:[]}, events={}, messages=[];
  const figma={fileKey:"adjust-mock",root:{children:[page]},currentPage:page,mixed:Symbol("mixed"),
    showUI(){},on(type,f){events[type]=f;},ui:{postMessage:m=>messages.push(m)},getNodeByIdAsync:async()=>null};
  const layers=installAdjustments(figma,page), scope={documentId:figma.fileKey,pageId:page.id};
  const context=vm.createContext({figma,__html__:"",Buffer,console});
  vm.runInContext(fs.readFileSync("dist/code.js","utf8"),context);
  const post=m=>figma.ui.onmessage(m);
  const send=async(type,payload)=>{
    await context.handleAgentCommand("test",{type,payload});
    const answer=messages.filter(m=>m.type==="agent-result").at(-1);
    if (!answer.ok) throw new Error(answer.error);
    return answer.result;
  };
  const review=(plan,approved=true)=>post({type:"review-adjust",planId:plan.planId,approved});
  const preview=async(target,change,other={})=>{
    layers.select(target);
    return send("preview-adjust",{...scope,nodeId:target.id,change,...other});
  };
  const apply=plan=>send("apply-adjust",{planId:plan.planId});
  return {...layers,scope,events,figma,context,page,messages,post,send,review,preview,apply};
}
const layout={kind:"layout",gap:12,left:16};
const instance=c=>({kind:"instance",sourceId:c.component.id,x:220,y:18});
const paint=c=>({kind:"paintStyle",sourceId:c.style.id});

test("read-only resource lookup limits scope, retains duplicates and rechecks the active page",async()=>{
  const c=fixture();
  const list=(kind,options)=>c.send("list-resources",{...c.scope,kind,...options});
  const components=await list("component",{query:"CHI"});
  assert.deepEqual(Array.from(components.items,x=>x.id),[c.component.id]);
  c.styles.push({...c.style,id:"gradient",paints:[{type:"GRADIENT_LINEAR"}]});
  const first=await list("paintStyle",{limit:1});
  assert.equal(first.nextOffset,1);
  assert.equal(first.total,2);
  assert.equal(first.items[0].swatch.variableId,"blue");
  const last=await list("paintStyle",{query:"Ocean",offset:1});
  assert.equal(last.items[0].id,"paint-2");
  assert.equal(last.nextOffset,undefined);
  for (const options of [{pageId:"other"},{documentId:"other"},{limit:0},{offset:-1},{kind:"import"}])
    await assert.rejects(list("component",options));
  c.figma.getLocalPaintStylesAsync=async()=>{c.figma.currentPage={id:"changed"};return c.styles;};
  await assert.rejects(list("paintStyle"),/current document/);
  assert.equal(c.context.pendingAdjustment,null);
});

test("layout approval is isolated, single-use and based on the exact old values",async()=>{
  const c=fixture(), plan=await c.preview(c.flow,layout);
  assert.deepEqual(JSON.parse(JSON.stringify(plan.action.changes)),[
    {field:"gap",before:4,after:12},{field:"left",before:8,after:16}]);
  assert.equal(c.flow.itemSpacing,4);
  await assert.rejects(c.apply(plan),/Approve/);
  await assert.rejects(c.send("preview-create",{}),/adjustment/);
  await assert.rejects(c.send("preview-batch",{}),/adjustment/);
  c.post({type:"review-create",planId:plan.planId,approved:true});
  c.review({planId:"another"});
  await assert.rejects(c.apply(plan),/Approve/);
  c.review(plan);
  assert.ok((await c.send("selection")).access.adjustmentApproved);
  await assert.rejects(c.send("apply-adjust",{planId:plan.planId,change:{top:3}}));
  const result=await c.apply(plan);
  assert.equal(result.result.changes.length,2);
  assert.equal(c.flow.itemSpacing,12);
  assert.equal(c.flow.paddingLeft,16);
  assert.equal(c.flow.paddingRight,12);
  assert.equal(c.flow.boundVariables.paddingTop.id,"inset");
  assert.equal(c.flow.children[0],c.rect);
  assert.equal((await c.send("selection")).access.adjustmentApproved,false);
  await assert.rejects(c.apply(plan),/Approve/);
});

test("locked, bound, overflowing, unknown or stale adjustments do not change the layout",async()=>{
  for(const edit of [{gap:4},{gap:1000},{top:12},{gap:-2},{gap:1.2},{gap:NaN},{width:120},{}]) {
    const c=fixture();
    await assert.rejects(c.preview(c.flow,{kind:"layout",...edit}));
    assert.equal(c.context.pendingAdjustment,null);
  }
  for (const mutate of [c=>c.root.locked=true,c=>c.root.visible=false,c=>c.root.type="INSTANCE",
    c=>c.flow.layoutWrap="WRAP",c=>c.flow.primaryAxisAlignItems="SPACE_BETWEEN",c=>c.rect.layoutGrow=1,
    c=>c.rect.locked=true,c=>c.flow.primaryAxisSizingMode="AUTO"]) {
    const c=fixture();mutate(c);
    await assert.rejects(c.preview(c.flow,layout));
  }
  for (const mutate of [c=>c.flow.paddingRight++,c=>c.root.x++,c=>c.flow.children.reverse(),
    c=>c.flow.boundVariables.itemSpacing={id:"gap"},c=>c.context.pendingAdjustment.plan.expiresAt=Date.now()-1,
    c=>c.events.selectionchange(),c=>c.events.currentpagechange(),c=>c.post({type:"reset-access"}),
    c=>c.select(c.root),c=>c.flow.name="Other",c=>c.rect.width++]) {
    const c=fixture(), plan=await c.preview(c.flow,layout);
    c.review(plan);mutate(c);
    await assert.rejects(c.apply(plan));
    assert.equal(c.flow.itemSpacing,4);
    assert.equal(c.context.pendingAdjustment,null);
  }
});

test("partial layout failure is rolled back and a failed rollback never reports success",async()=>{
  // 宿主重排后的真实位置可能超出预估，失败后仍需回读原间距。
  const fallback=fixture();
  Object.defineProperty(fallback.next,"x",{get:()=>fallback.flow.itemSpacing===4 ? 36 : 199});
  const before=await fallback.preview(fallback.flow,layout);
  fallback.review(before);
  await assert.rejects(fallback.apply(before),/Original spacing restored/);
  assert.equal(fallback.next.x,36);
  assert.equal(fallback.flow.paddingLeft,8);
  for (const recover of [true,false]) {
    const c=fixture(), plan=await c.preview(c.flow,layout);
    c.review(plan);
    let gap=4;
    Object.defineProperty(c.flow,"itemSpacing",{get:()=>gap,set:n=>{
      if (!recover && n===4) throw Error("locked");
      gap=n;
    }});
    Object.defineProperty(c.flow,"paddingLeft",{get:()=>8,set(){throw Error("unavailable");}});
    await assert.rejects(c.apply(plan),recover ? /Original spacing restored/ : /recovery unconfirmed/);
    assert.equal(gap,recover ? 4 : 12);
    assert.equal(c.context.pendingAdjustment,null);
  }
});

test("a detached component returned by a stale id cannot be read, rendered or inserted",async()=>{
  const c=fixture();
  c.component.parent=null;
  c.component.removed=false;
  assert.equal(await c.context.getAgentNode(c.component.id),null);
  await assert.rejects(c.send("get-screen-details",{nodeId:c.component.id}),/not found/);
  await assert.rejects(c.send("render-screens",{nodeIds:[c.component.id],pageId:c.page.id}),/not found|not a screen|unavailable/i);
  await assert.rejects(c.preview(c.root,instance(c)),/local component/);
  assert.equal((await c.send("list-resources",{...c.scope,kind:"component"})).total,0);
});

test("an instance is appended at its reviewed offset and verified against the main component",async()=>{
  const c=fixture(), count=c.created.length, plan=await c.preview(c.root,instance(c));
  assert.equal(plan.action.source.id,c.component.id);
  assert.equal(c.created.length,count);
  c.review(plan);
  const {result}=await c.apply(plan);
  const child=c.root.children.at(-1);
  assert.equal(child.id,result.instanceId);
  assert.equal(result.componentId,c.component.id);
  assert.equal(child.x,220);
  assert.equal(child.y,18);
  assert.equal(c.root.children[0],c.flow);
  assert.equal(c.root.children.length,2);
  await assert.rejects(c.apply(plan));
});

test("foreign, recursive, changed or stale instance sources never produce an instance",async()=>{
  for (const mutate of [c=>c.component.remote=true,c=>c.component.visible=false,c=>c.component.parent=c.root,
    c=>c.component.parent={id:"away",type:"PAGE"},c=>c.component.width=200,c=>c.component.rotation=30]) {
    const c=fixture();mutate(c);
    await assert.rejects(c.preview(c.root,instance(c)));
    assert.equal(c.root.children.length,1);
  }
  for (const mutate of [c=>c.component.name="Other",c=>c.component.fills=[],c=>c.component.removed=true,
    c=>c.figma.getNodeByIdAsync=async()=>null,c=>c.flow.y++,
    c=>c.figma.getNodeByIdAsync=async()=>{c.events.selectionchange();return c.component;}]) {
    const c=fixture(),plan=await c.preview(c.root,instance(c));c.review(plan);mutate(c);
    await assert.rejects(c.apply(plan));
    assert.equal(c.root.children.length,1);
  }
  const c=fixture();
  c.figma.getNodeByIdAsync=async()=>{c.events.selectionchange();return c.component;};
  await assert.rejects(c.preview(c.root,instance(c)),/changed/);
  assert.equal(c.context.pendingAdjustment,null);
});

test("bad instance readback, revocation and cleanup failures have distinct outcomes",async()=>{
  for (const mode of ["different","revoked","residual"]) {
    const c=fixture(),plan=await c.preview(c.root,instance(c));c.review(plan);
    const create=c.component.createInstance.bind(c.component);
    let id;
    c.component.createInstance=()=>{
      const child=create();id=child.id;
      child.getMainComponentAsync=async()=>{
        if (mode==="revoked") c.review(plan,false);
        return mode==="revoked" ? c.component : {id:"other"};
      };
      if (mode==="residual") child.remove=()=>{throw Error("locked");};
      return child;
    };
    await assert.rejects(c.apply(plan),e=>mode==="residual"
      ? e.message.includes("unconfirmed") && e.message.includes(id) : e.message.includes("No new instance"));
    assert.equal(c.root.children.length,mode==="residual" ? 2 : 1);
    assert.equal(c.root.children[0],c.flow);
  }
});

test("style binds by exact id without disturbing radius bindings or opacity",async()=>{
  const c=fixture(), plan=await c.preview(c.rect,paint(c));
  assert.equal(plan.action.source.swatch.color,"#003399");
  assert.equal(plan.action.before.color,"#FF8000");
  assert.equal(c.rect.fillStyleId,"");
  c.review(plan);
  const {result}=await c.apply(plan);
  assert.equal(result.styleId,c.style.id);
  assert.equal(result.after.variableId,"blue");
  assert.equal(c.rect.fillStyleId,c.style.id);
  assert.equal(c.rect.boundVariables.topLeftRadius.id,"radius");
  assert.equal(c.rect.opacity,.85);
  await assert.rejects(c.preview(c.rect,paint(c)),/without style/);
});

test("inherited mode additions after binding are allowed while earlier mode changes invalidate approval",async()=>{
  for(const mode of ["existing","new","explicit","during"]) {
    const c=fixture();
    c.rect.resolvedVariableModes={geometry:"compact",theme:"day"};
    c.root.explicitVariableModes={theme:"day"};
    const plan=await c.preview(c.rect,paint(c));c.review(plan);
    const set=c.rect.setFillStyleIdAsync.bind(c.rect);
    if (mode==="existing") c.rect.resolvedVariableModes.theme="night";
    if (mode==="explicit") c.root.explicitVariableModes.theme="night";
    c.rect.setFillStyleIdAsync=async id=>{
      await set(id);
      c.rect.resolvedVariableModes.palette="blue";
      if (mode==="during") c.rect.resolvedVariableModes.geometry="large";
    };
    if (mode==="new") {
      assert.ok((await c.apply(plan)).applied);
      assert.equal(c.rect.resolvedVariableModes.theme,"day");
    } else {
      await assert.rejects(c.apply(plan),/changed|preserved/);
      assert.equal(c.rect.fillStyleId,"");
    }
  }
});

test("fill bindings, changed resources, or conflicting paint edits are protected",async()=>{
  for(const mutate of [c=>c.rect.boundVariables.fills=[{id:"saved"}],c=>c.rect.fills=c.style.paints,
    c=>c.rect.fillStyleId="existing",c=>c.rect.fills=[{type:"IMAGE"}],c=>c.style.remote=true,
    c=>c.style.paints[0].visible=false,c=>c.rect.fills=[...c.rect.fills,...c.rect.fills]]) {
    const c=fixture();mutate(c);
    await assert.rejects(c.preview(c.rect,paint(c)));
  }
  for(const mutate of [c=>c.style.paints[0].opacity=.1,c=>c.rect.fills[0].color.r=0,
    c=>c.rect.opacity=.5,c=>c.rect.fillStyleId="another",c=>c.style.remote=true]) {
    const c=fixture(),plan=await c.preview(c.rect,paint(c));c.review(plan);mutate(c);
    await assert.rejects(c.apply(plan));
    assert.notEqual(c.rect.fillStyleId,c.style.id);
  }
  for(const mode of ["revoke","failed","conflict"]) {
    const c=fixture(),plan=await c.preview(c.rect,paint(c));c.review(plan);
    const set=c.rect.setFillStyleIdAsync.bind(c.rect), original=c.rect.fills;
    c.rect.setFillStyleIdAsync=async id=>{
      await set(id);
      if (mode==="revoke") c.events.selectionchange();
      else if (mode==="failed") throw Error("host refused");
      else c.rect.fillStyleId="newer-style";
    };
    await assert.rejects(c.apply(plan),mode==="conflict" ? /recovery unconfirmed/ : /preserved/);
    assert.equal(c.rect.fillStyleId,mode==="conflict" ? "newer-style" : "");
    if (mode!=="conflict") assert.equal(c.rect.fills,original);
  }
});

test("review shows exact before and after, IDs and sources and cannot approve a different plan",async()=>{
  for(const [name,change,parts] of [["flow",()=>layout,["4 → 12","8 → 16","HORIZONTAL"]],
    ["root",instance,["Chip","(220, 18)","100 × 28"]],["rect",paint,["Ocean","blue","#003399","#FF8000"]]]) {
    const c=fixture(),plan=await c.preview(c[name],change(c));
    const {window,messages,element:el}=openUi();
    const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
    post({type:"adjust-review",plan});
    assert.equal(el("review").hidden,false);
    assert.equal(el("allowEdit").disabled,true);
    for(const part of [...parts,plan.nodeId,plan.action.source?.id || "Row"])
      assert.ok(el("changes").textContent.includes(part),part);
    post({type:"create-approved",planId:plan.planId});
    post({type:"adjust-review",plan:null,planId:"old"});
    assert.equal(el("approveBatch").hidden,false);
    el("approveBatch").onclick();
    assert.deepEqual({...messages.at(-1)},{type:"review-adjust",planId:plan.planId,approved:true});
    post({type:"adjust-approved",planId:plan.planId});
    assert.equal(el("approveBatch").hidden,true);
    el("dismissBatch").onclick();
    assert.equal(messages.at(-1).approved,false);
    post({type:"adjust-review",plan:null,planId:plan.planId});
    assert.equal(el("review").hidden,true);
    assert.equal(el("allowEdit").disabled,false);
  }
});
