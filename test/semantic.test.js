import test from "node:test";
import assert from "node:assert/strict";
import { PNG } from "pngjs";
import { analyzeScreen, recipeSchema, visualDistance } from "../src/semantic.js";

test("dynamic keys are unique and percentages require an explicit slider", () => {
  const track = {nodeId:"a",role:"slider",stateId:"b",bindingKey:"load"};
  const text = {nodeId:"c",bindingKey:"label",percentOf:"load"};
  assert.ok(recipeSchema.safeParse({layers:[text,track]}).success);
  for (const bad of [{bindingKey:"load"},{percentOf:"missing"},{fallbackFontGuid:"Assets/font.asset"},{shared:true}])
    assert.equal(recipeSchema.safeParse({layers:[track,{...text,...bad}]}).success,false);
});

function pixels(color, width = 8, height = 8) {
  const img = new PNG({ width, height });
  for (let i=0; i<img.data.length; i+=4) img.data.set(color, i);
  return img;
}
const rect = { x: 0, y: 0, width: 8, height: 8 };
const node = (nodeId, parentId, name = nodeId, type = "FRAME", bounds = rect) =>
  ({ nodeId, parentId, name, type, bounds });
const root = { ...node("root","","UI","FRAME",{...rect,width:40,height:30}), clipsContent: true };
const asset = (nodeId, name, bounds) => ({...node(nodeId,"section",name,"FRAME",bounds), ancestorPath:["切图"]});

// 两页游标模拟，使用真实 PNG 编解码和不同位置的投影。
function analyze(nodes, assets, images = {}) {
  const bridge = {
    async sendPluginCommand(_, {type,payload}) {
      if (type === "get-screen-details") return {nodes:[root,...nodes]};
      if (type === "list-screens") return payload.cursor ? { pages:[{screens:assets}] }
        : {pages:[{screens:[root]}], nextCursor:"2"};
      assert.equal(type,"render-screens");
      assert.ok(payload.nodeIds.length <= 10);
      return {items:payload.nodeIds.filter(nodeId=>images[nodeId]!==null).map(nodeId => ({
        nodeId, pngBase64:PNG.sync.write(images[nodeId] || pixels([0,0,0,255])).toString("base64"),
        renderBounds:images[nodeId]?.bounds,
      }))};
    },
  };
  return analyzeScreen(bridge, {}, {nodeId:"root", pageId:"p"});
}

test("premultiplied samples and visual diff respect alpha, dimensions and threshold", () => {
  const a = pixels([255,0,0,0]), b = pixels([0,128,255,0]);
  assert.equal(visualDistance(a,b),0);

});

test("recipe validates state pairs, roles, viewport and strict fields", () => {
  const recipe = layer => recipeSchema.safeParse({layers:[{nodeId:"a",...layer}]}).success;
  assert.ok(recipe({role:"toggle",stateId:"b",group:"tabs",selected:true}));
  assert.ok(recipe({role:"slider",stateId:"fill",value:.6}));
  for (const layer of [{role:"toggle"},{role:"image",stateId:"b"},{role:"button",selected:true},
    {role:"scroll",viewportHeight:-1},{role:"slider",value:2},{unknown:"x"}])
    assert.equal(recipe(layer),false);
});

test("cropped silhouette pairs a misnamed icon and flags a possible scene backdrop", async () => {
  const shadow = pixels([0,0,0,0],12,14);
  shadow.bounds = {x:-1,y:-4,width:12,height:14};
  const normal = pixels([255,0,0,255]);
  PNG.bitblt(normal,shadow,0,0,8,8,1,4);
  const result = await analyze([{...node("bg","root","scene","RECTANGLE",root.bounds), imageFill:true},
    node("bad","root","Wrong name")], [asset("normal","返回-默认"),asset("alt","返回-悬停")],
    {bad:shadow,normal,alt:pixels([0,255,255,255])});
  assert.equal(result.suggestedMode,"overlay");
  assert.deepEqual(result.overlayExclude,["bg"]);
  assert.equal(result.recipe.layers[0].sourceId,"normal");
  assert.equal(result.recipe.layers[0].stateId,"alt");
  assert.equal(result.recipe.layers[0].role,"button");
});

test("identical cropped pixels do not hide an asymmetric shadow or a changed render origin",async()=>{
  function painted(pad,x=-1) {
    const image=pixels([0,0,0,0],12,14);
    image.bounds={x,y:-4,width:12,height:14};
    PNG.bitblt(pixels([255,0,0,255]),image,0,0,8,8,1,4);
    image.data[3]=pad;
    return image;
  }
  const compare=(a,b)=>analyze([node("target","root")],[asset("logo","Logo")],{target:a,logo:b});
  for (const [a,b] of [[painted(57),painted(0)],[painted(0),painted(57)]]) {
    const r=await compare(a,b);
    assert.equal(r.review[0].best.distance,0);
    assert.equal(r.review[0].reason,"paint-mismatch");
    assert.equal(r.recipe.layers.length,0);
  }
  assert.equal((await compare(painted(20),painted(20,-2))).recipe.layers.length,0);
  const exact=await compare(painted(57),painted(57));
  assert.equal(exact.pairs[0].pixelMatch,true);
  assert.equal(exact.recipe.layers[0].sourceId,"logo");
});

test("empty or downsampled matches are never proposed as verified source images",async()=>{
  const clear=pixels([0,0,0,0]);
  const empty=await analyze([node("a","root")],[asset("b","Empty")],{a:clear,b:clear});
  assert.equal(empty.review[0].reason,"empty-render");
  const large={...rect,width:768};
  const scaled=await analyze([node("a","root","A","FRAME",large)],[asset("b","Big",large)]);
  assert.equal(scaled.review[0].reason,"thumbnail-only");
  const similar=await analyze([node("a","root")],[asset("b","Near",{...rect,width:9})]);
  assert.equal(similar.review[0].reason,"layout-mismatch");
});

test("ambiguous assets and text-bearing panels cannot be silently replaced", async () => {
  const nodes = [node("candidate","root")];
  const duplicate = await analyze(nodes,[asset("a","icon"),asset("b","icon")]);
  assert.equal(duplicate.review.length,1);
  assert.equal(duplicate.recipe.layers.length,0);
  const panel = await analyze([...nodes,{...node("title","candidate","text","TEXT"),text:"中文"}],[asset("a","panel")]);
  assert.equal(panel.review[0].reason,"text-mismatch");
  assert.equal(panel.recipe.layers.length,0);
});

test("nested matches preserve only the outer asset and infer overflowing scroll content", async () => {
  const nested = await analyze([node("a","root"),node("b","a"),node("c","b")],[asset("icon","icon")]);
  assert.deepEqual(nested.recipe.layers.map(l => l.nodeId),["a"]);
  const scroll = await analyze([{...node("clip","root"),clipsContent:true},node("body","clip","content","GROUP",{...rect,height:30})],[]);
  assert.equal(scroll.recipe.layers[0].viewportHeight,8);
  assert.equal(scroll.recipe.layers[0].role,"scroll");
});

test("same-name state assets need matching section, set, digest and a single distinct companion",async()=>{
  const target=node("card","root"), images={alt:pixels([255,255,255,255])};
  const normal={...asset("normal","Tab-default"),sectionId:"local"};
  const alt={...asset("alt","Tab-selected"),sectionId:"local"};
  const paired=await analyze([target],[normal,alt],images);
  assert.deepEqual(paired.pairs[0].stateEvidence,{normal:"normal",alternate:"alt",state:"selected",sectionId:"local"});
  assert.equal(paired.controls[0].evidence,"state-pair");
  assert.equal(paired.recipe.layers[0].role,"toggle");
  assert.equal(paired.recipe.layers[0].selected,false);
  for (const change of [{sectionId:"other"},{assetParentId:"other"},{componentSet:{nodeId:"other"}},{textDigest:["Different"]}]) {
    const result=await analyze([target],[normal,{...alt,...change}],images);
    assert.equal(result.recipe.layers.length,0);
    assert.equal(result.review[0].reason,"unconfirmed-state");
  }
  const mixed=await analyze([target],[normal,alt,{...normal,nodeId:"copy",sectionId:"other"}],images);
  assert.equal(mixed.review[0].reason,"ambiguous-match");
  assert.equal(mixed.recipe.layers.length,0);
  const hint=await analyze([node("btn","root","Button")],[asset("a","Button")]);
  assert.equal(hint.controls[0].evidence,"name-only");
  assert.equal(hint.recipe.layers[0].role,"image");
});

test("a missing competitor blocks substitution and leaves unrelated matches usable",async()=>{
  const wide={...rect,width:20};
  const result=await analyze([node("a","root"),node("b","root","b","FRAME",wide)],
    [asset("one","Logo"),asset("missing","Logo"),asset("other","Stamp",wide)],{missing:null});
  assert.deepEqual(result.coverage.missingIds,["missing"]);
  assert.equal(result.review[0].reason,"missing-thumbnail");
  assert.deepEqual(result.recipe.layers.map(l=>l.nodeId),["b"]);
});

test("large candidate lists account for partial comparisons and never rank a subset of one group",async()=>{
  const nodes=Array.from({length:520},(_,i)=>node("a"+i,"root","Button"));
  const result=await analyze(nodes,[asset("icon","Icon")]);
  assert.equal(result.coverage.nodes,521);
  assert.equal(result.coverage.rendered,150);
  assert.equal(result.recipe.layers.length,149);
  assert.equal(result.coverage.skippedTargets,371);
  assert.equal(result.review.length,200);
  assert.equal(result.coverage.reviewOmitted,171);
  assert.equal(result.coverage.controlsOmitted,320);
  const crowded=await analyze([nodes[0]],Array.from({length:150},(_,i)=>asset("icon"+i,"Icon")));
  assert.equal(crowded.coverage.rendered,0);
  assert.equal(crowded.review[0].reason,"thumbnail-limit");
  assert.equal(crowded.recipe.layers.length,0);
});

test("incomplete or inconsistent analysis trees cannot leak a partial export recipe",async()=>{
  for (const tree of [{nodes:[root],truncated:true},
    {nodes:[],coverage:{nodes:10000,reason:"node-limit"},truncated:true}]) {
    const result=await analyzeScreen({sendPluginCommand(_,cmd){
      assert.equal(cmd.type,"get-screen-details");
      return tree;
    }},{},{nodeId:"root",pageId:"p"});
    assert.ok(result.coverage.truncated);
    assert.equal(result.coverage.reason,tree.coverage?.reason || "incomplete-tree");
    assert.equal(result.recipe,null);
  }
  await assert.rejects(analyze([node("a","a")],[]),/hierarchy/);
  await assert.rejects(analyze([node("a","root"),node("a","root")],[]),/hierarchy/);
});

test("analysis refuses repeated cursors and avoids substituting text with the same truncated prefix",async()=>{
  const repeated={sendPluginCommand(_,cmd) {
    return cmd.type==="get-screen-details" ? {nodes:[root]} : {pages:[{screens:[]}],nextCursor:"same"};
  }};
  await assert.rejects(analyzeScreen(repeated,{},{nodeId:"root",pageId:"p"}),/Repeated page cursor/);
  const prefix="a".repeat(48);
  const review=await analyze([node("box","root"),{...node("text","box","Label","TEXT"),text:prefix+"b"}],
    [{...asset("panel","Panel"),textDigest:[prefix]}]);
  assert.equal(review.review[0].reason,"text-mismatch");
  assert.equal(review.recipe.layers.length,0);
});

test("anchors are opt-in and slider followers keep driven geometry", () => {
  const layer={nodeId:"a",anchorX:"MIN",anchorY:"SCALE"};
  assert.ok(recipeSchema.safeParse({responsive:true,layers:[layer]}).success);
  assert.ok(!recipeSchema.safeParse({layers:[layer]}).success);
  assert.ok(!recipeSchema.safeParse({responsive:true,layers:[{...layer,followSlider:"b"}]}).success);
});
