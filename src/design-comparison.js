import { isDeepStrictEqual as equal } from "node:util";
import { indexDesignAssets, sameDesignSource } from "./design-files.js";
import { validateDesign } from "./protocol.js";

function group(list,key) {
  const result=new Map();
  for (const item of list || []) {
    const id=item[key];
    if (!result.has(id)) result.set(id,[]);
    result.get(id).push(item);
  }
  return result;
}

function snapshot(pkg) {
  const {nodes,design,prototype,components,designSystem}=pkg;
  const assets=indexDesignAssets(pkg);
  const image=key=>key ? assets.paths.get(key.toLowerCase()) : null;
  return {nodes:new Map(nodes.map(n=>[n.id,n])),children:group(nodes,"parentId"),
    layers:new Map(design.layers.map(l=>[l.nodeId,l])),assets,image,
    usages:group(designSystem?.usages,"nodeId"),instances:group(components?.usages,"nodeId"),
    reactions:group(prototype?.reactions,"nodeId")};
}

// 先剔除增删和换父，再取最长递增子序列。只报告解释新顺序所需的最少移动项。
function reordered(before,after) {
  const old=new Map(before.map((id,i)=>[id,i]));
  const common=after.filter(id=>old.has(id)), tail=[], previous=[];
  for (let i=0;i<common.length;i++) {
    let left=0,right=tail.length;
    while (left<right) {
      const mid=(left+right)>>>1;
      if (old.get(common[tail[mid]])<old.get(common[i])) left=mid+1;
      else right=mid;
    }
    previous[i]=left ? tail[left-1] : -1;
    tail[left]=i;
  }
  const changed=new Set(common);
  for (let i=tail.at(-1);i>=0;i=previous[i]) changed.delete(common[i]);
  return changed;
}

function siblingMoves(a,b) {
  const moved=new Set();
  for (const [parent,rows] of a.children) {
    const next=b.children.get(parent);
    if (!next) continue;
    for (const id of reordered(rows.map(n=>n.id),next.map(n=>n.id))) moved.add(id);
  }
  return moved;
}

function except(value,keys) {
  if (!value) return value;
  const rest={...value};
  for (const key of keys) delete rest[key];
  return rest;
}

// 原稿边界是世界坐标。比较相对父级的平移，父组整体移动时不把所有后代标为移动。
function relative(box,parent) {
  if (!box) return box;
  const round=n=>Number(n.toFixed(5));
  return [round(box.x-(parent?.x || 0)),round(box.y-(parent?.y || 0))];
}

function position(node,index) {
  const parent=index.nodes.get(node.parentId);
  return [relative(node.bounds,parent?.bounds),node.transform?.[0]?.[2],node.transform?.[1]?.[2]];
}

function dimensions(box) {
  return box && [box.width,box.height];
}

function textChanges(oldValue,newValue,kinds) {
  const content=value=>typeof value==="string" ? value : value?.characters;
  if (content(oldValue)!==content(newValue)) kinds.add("text");
  if (typeof oldValue==="string" && typeof newValue==="string") return;
  if (!equal(except(oldValue,["characters"]),except(newValue,["characters"]))) kinds.add("textStyle");
}

function rawChanges(x,y,a,b,kinds) {
  if (x.parentId!==y.parentId) kinds.add("reparented");
  if (x.name!==y.name) kinds.add("renamed");
  if (x.type!==y.type) kinds.add("type");
  if (!equal(position(x,a),position(y,b))) kinds.add("moved");
  if (!equal(dimensions(x.bounds),dimensions(y.bounds))) kinds.add("resized");
  const linear=n=>Array.isArray(n.transform) ? n.transform.map(row=>row.slice(0,2)) : n.transform;
  if (!equal(linear(x),linear(y))) kinds.add("transform");
  textChanges(x.text,y.text,kinds);
  if (!equal(x.fills,y.fills)) {
    kinds.add("fills");
    const images=n=>Array.isArray(n.fills) ? n.fills.filter(f=>f?.type==="IMAGE").map(f=>f.imageHash) : [];
    if (!equal(images(x),images(y))) kinds.add("imageFill");
  }
  if (!equal(x.layout,y.layout) || !equal(x.layoutItem,y.layoutItem)) kinds.add("layout");
  const known=["id","parentId","name","type","bounds","transform","text","fills","layout","layoutItem"];
  if (!equal(except(x,known),except(y,known))) kinds.add("properties");
}

function sliceChanges(id,a,b,kinds) {
  const x=a.layers.get(id),y=b.layers.get(id);
  if (!x || !y) {
    if (x!==y) kinds.add(x ? "sliceRemoved" : "sliceAdded");
    return;
  }
  if (a.image(x.image)!==b.image(y.image)) kinds.add(y.type==="TEXT" ? "textImage" : "image");
  if (a.image(x.ui?.stateImage)!==b.image(y.ui?.stateImage)) kinds.add("stateImage");
  if (!equal(except(x.ui,["stateImage"]),except(y.ui,["stateImage"]))) kinds.add("interaction");
  textChanges(x.text,y.text,kinds);
  function boxes(layer,origin) {
    return [layer.bounds,layer.layoutBounds,layer.exportBounds].map(r=>[relative(r,origin),dimensions(r)]);
  }
  if (!equal(boxes(x,a.nodes.get(id).bounds),boxes(y,b.nodes.get(id).bounds))) kinds.add("sliceGeometry");
  if (x.nodeName!==y.nodeName) kinds.add("renamed");
  const known=["nodeName","bounds","layoutBounds","exportBounds","siblingIndex","image","text","ui"];
  if (!equal(except(x,known),except(y,known))) kinds.add("slice");
}

function packageChanges(first,second,a,b) {
  const changes=[];
  const ignored=["nodes","assets","design","components","prototype","designSystem","exportedAt"];
  if (!equal(except(first,ignored),except(second,ignored))) changes.push("package");
  if (!equal(except(first.design,["layers","referenceImage"]),except(second.design,["layers","referenceImage"])))
    changes.push("design");
  if (a.image(first.design.referenceImage)!==b.image(second.design.referenceImage)) changes.push("reference");
  if (!equal(a.assets.paths,b.assets.paths)) changes.push("assets");
  for (const [key,items] of [["designSystem","usages"],["components","usages"],["prototype","reactions"]]) {
    if (!equal(except(first[key],[items]),except(second[key],[items]))) changes.push(key);
  }
  return changes;
}

/** 统计需要交付的唯一文件内容。保留每个路径的引用，分清基线已有与本批重复。 */
function assetSummary(a,b) {
  let reused=0,reusedBytes=0,neededBytes=0;
  for (const [hash,entry] of b.unique) {
    if (a.unique.has(hash)) {reused++;reusedBytes+=entry.bytes;}
    else neededBytes+=entry.bytes;
  }
  return {before:a.paths.size,after:b.paths.size,unique:b.unique.size,duplicates:b.paths.size-b.unique.size,
    reused,needed:b.unique.size-reused,retired:a.unique.size-reused,afterBytes:b.bytes,
    reusedBytes,neededBytes,duplicateBytes:b.bytes-reusedBytes-neededBytes};
}

/** 对比同源 v1 设计，统计覆盖全部节点。按新稿树序再按旧稿删除顺序分页，只返回 ID 和变更分类。 */
export function compareDesigns(first,second,{offset=0,limit=100}={}) {
  if (!Number.isInteger(offset) || offset<0 || !Number.isInteger(limit) || limit<1 || limit>500)
    throw new Error("Use a non-negative offset and a limit between 1 and 500.");
  validateDesign(first);
  validateDesign(second);
  sameDesignSource(first,second);
  const a=snapshot(first),b=snapshot(second), siblings=siblingMoves(a,b);
  const order=reordered([...a.layers.keys()],[...b.layers.keys()]);
  // 只在两次都导出了相应元数据时报告逐节点变化，避免把关闭导出选项当成删除绑定。
  const optional=[["designSystem","usages","bindings"],["components","instances","component"],["prototype","reactions","prototype"]];
  const comparable=optional.filter(([key])=>first[key] && second[key]);
  const missingMetadata=optional.map(([key])=>key).filter(key=>!!first[key]!==!!second[key]);
  const stats={before:a.nodes.size,after:b.nodes.size,added:0,removed:0,modified:0,unchanged:0};
  const counts={},changes=[];
  let total=0;
  function record(id,kinds) {
    for (const key of kinds) counts[key]=(counts[key] || 0)+1;
    if (total>=offset && changes.length<limit) changes.push({nodeId:id,kinds:[...kinds]});
    total++;
  }
  for (const [id,y] of b.nodes) {
    const x=a.nodes.get(id);
    if (!x) {stats.added++;record(id,["added"]);continue;}
    const kinds=new Set();
    rawChanges(x,y,a,b,kinds);
    sliceChanges(id,a,b,kinds);
    if (siblings.has(id) || order.has(id)) kinds.add("reordered");
    for (const [,key,category] of comparable) {
      if (!equal(a[key].get(id),b[key].get(id))) kinds.add(category);
    }
    if (kinds.size) {stats.modified++;record(id,kinds);}
    else stats.unchanged++;
  }
  for (const id of a.nodes.keys()) if (!b.nodes.has(id)) {
    stats.removed++;
    record(id,["removed"]);
  }
  const global=packageChanges(first,second,a,b);
  return {source:{documentId:first.source.documentId,pageId:first.source.pageId,nodeId:first.source.nodeId},
    unchanged:!total && !global.length,nodes:stats,counts,packageChanges:global,missingMetadata,
    scaleChanged:first.design.imageScale!==second.design.imageScale,assets:assetSummary(a.assets,b.assets),
    total,offset,changes,nextOffset:offset+changes.length<total ? offset+changes.length : null};
}
