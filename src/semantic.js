import { z } from "zod";
import { PNG } from "pngjs";

const id = z.string().min(1).max(128);
// 业务键独立于图层名。字体选择由消费者决定。
const binding = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/);
export const recipeSchema = z.object({
  responsive: z.boolean().optional(),
  exclude: z.array(id).max(30).default([]),
  layers: z.array(z.object({
    nodeId: id, name: z.string().trim().min(1).max(100).optional(),
    role: z.enum(["image", "button", "toggle", "slider", "scroll"]).default("image"),
    anchorX: z.enum(["MIN","CENTER","MAX","STRETCH","SCALE"]).optional(),
    anchorY: z.enum(["MIN","CENTER","MAX","STRETCH","SCALE"]).optional(),
    bindingKey: binding.optional(), percentOf: binding.optional(),
    followSlider: id.optional(), sourceId: id.optional(), stateId: id.optional(), group: id.optional(),
    badge: z.object({ sourceId: id, x: z.number().nonnegative(), y: z.number().nonnegative() }).strict().optional(),
    selected: z.boolean().optional(), value: z.number().min(0).max(1).optional(),
    shared: z.boolean().optional(), viewportHeight: z.number().positive().max(32768).optional(),
  }).strict().superRefine((layer, ctx) => {
    const bad = message => ctx.addIssue({ code: "custom", message });
    if (layer.percentOf && (!layer.bindingKey || layer.role !== "image" || layer.shared || layer.followSlider || layer.sourceId))
      bad("Text needs a separate bindingKey and original text layer.");
    if (layer.role !== "toggle" && (layer.group || layer.selected || layer.badge)) bad("Only Toggle can have a group, badge or selected state.");
    if (["toggle","slider"].includes(layer.role) && !layer.stateId) bad("State sprite required.");
    if (["scroll","image"].includes(layer.role) && layer.stateId) bad("Unexpected state sprite.");
    if (layer.shared && !["button","image"].includes(layer.role)) bad("Only Button or Image can be shared.");
    if (layer.followSlider && layer.role !== "image") bad("Slider decoration must be an Image.");
    if (layer.viewportHeight && layer.role !== "scroll") bad("Only scroll has a viewport.");
  })).max(200).default([]),
}).strict().superRefine(({layers,responsive}, ctx) => {
  const keys = new Map();
  for (const layer of layers) {
    if ((layer.anchorX || layer.anchorY) && (!responsive || layer.followSlider))
      ctx.addIssue({code:"custom",message:"Anchors require responsive layout and an independent layer."});
    if (!layer.bindingKey) continue;
    if (keys.has(layer.bindingKey)) ctx.addIssue({code:"custom",message:"Duplicate bindingKey: " + layer.bindingKey});
    keys.set(layer.bindingKey, layer.role);
  }
  for (const layer of layers) {
    if (layer.percentOf && keys.get(layer.percentOf) !== "slider")
      ctx.addIssue({code:"custom",message:"percentOf requires a Slider bindingKey."});
  }
});

function stateName(name) {
  const match = name.match(/^(.*?)[ _-]*(默认|常态|悬停|选中|normal|default|hover|selected)$/i);
  if (!match) return { key: name, state: "" };
  const state = /默认|常态|normal|default/i.test(match[2]) ? "normal"
    : /悬停|hover/i.test(match[2]) ? "hover" : "selected";
  return { key: match[1].trim(), state };
}

function similarSize(a, b) {
  return a && b && Math.abs(a.width - b.width) <= 2 && Math.abs(a.height - b.height) <= 2;
}

// 比较预乘色和透明度，忽略透明边缘的底色。统一采样网格可兼容少量阴影留白。
export function visualDistance(a, b) {
  let total = 0;
  for (let y = 0; y < 48; y++) for (let x = 0; x < 48; x++) {
    const pos = p => (Math.floor((y + .5) * p.height / 48) * p.width + Math.floor((x + .5) * p.width / 48)) * 4;
    const i = pos(a), j = pos(b);
    const aa = a.data[i + 3], ab = b.data[j + 3];
    total += Math.abs(aa - ab);
    for (let k = 0; k < 3; k++) total += Math.abs(aa * a.data[i + k] - ab * b.data[j + k]) / 255;
  }
  return total / (48 * 48 * 4);
}

// 按 Figma 的实际渲染边界裁掉外部投影，非对称阴影不能用居中裁剪。
function layoutImage(img, r, bounds, scale) {
  if (!r) return img;
  const x = Math.round((bounds.x - r.x) * scale), y = Math.round((bounds.y - r.y) * scale);
  const width = Math.round(bounds.width * scale), height = Math.round(bounds.height * scale);
  if (!x && !y && width===img.width && height===img.height) return img;
  if (x < 0 || y < 0 || width < 1 || height < 1 || x + width > img.width || y + height > img.height) return img;
  const cropped = new PNG({ width, height });
  PNG.bitblt(img, cropped, x, y, width, height, 0, 0);
  return cropped;
}

/** 轮廓和裁剪图只用于排序。决定替换前，按布局原点核对完整位图，包含阴影和描边。 */
function matchImage(item,bounds,scale) {
  const png=PNG.sync.read(Buffer.from(item.pngBase64,"base64"));
  const render=item.renderBounds || bounds;
  return {png,bounds,scale,layout:layoutImage(png,item.renderBounds,bounds,scale),
    x:Math.round((render.x-bounds.x)*scale),y:Math.round((render.y-bounds.y)*scale)};
}

function paintDifference(a,b) {
  if (a.scale!==1 || b.scale!==1) return "thumbnail-only";
  if (Math.abs(a.bounds.width-b.bounds.width)>.01 || Math.abs(a.bounds.height-b.bounds.height)>.01)
    return "layout-mismatch";
  // 分别扫描有效像素，避免为相距很远的渲染区域分配一张巨大的联合画布。
  function check(source,target) {
    const {width,height,data}=source.png, other=target.png;
    let painted=false;
    for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
      const i=(y*width+x)*4;
      if (!data[i+3]) continue;
      painted=true;
      const u=source.x+x-target.x, v=source.y+y-target.y;
      if (u<0 || v<0 || u>=other.width || v>=other.height) return "paint-mismatch";
      const j=(v*other.width+u)*4;
      if (data[i]!==other.data[j] || data[i+1]!==other.data[j+1] ||
          data[i+2]!==other.data[j+2] || data[i+3]!==other.data[j+3]) return "paint-mismatch";
    }
    return painted ? "" : "empty-render";
  }
  return check(a,b) || check(b,a);
}

// 小图标的半透明底可能依赖页面背景。只在有明显彩色前景时比较轮廓。
function iconDistance(a,b) {
  if (a.width > 96 || a.height > 96 || a.width !== b.width || a.height !== b.height) return Infinity;
  const mask = (d,i) => (Math.max(d[i],d[i+1],d[i+2])-Math.min(d[i],d[i+1],d[i+2]))*d[i+3]/255 > 80;
  let count = 0, diff = 0;
  for (let i=0; i<a.data.length; i+=4) {
    const x = mask(a.data,i), y = mask(b.data,i);
    if (x || y) count++;
    if (x !== y) diff++;
  }
  return count < 10 || count > a.width*a.height*.55 ? Infinity : 100 * diff / count;
}

/** 只生成候选。调用者确认排除范围和状态关系后再传入导出工具。 */
export async function analyzeScreen(bridge, client, args) {
  const send = (type, payload) => bridge.sendPluginCommand(client, { type, payload }, 120000);
  // 旧插件忽略 analysisOnly，仍受普通详情上限约束。截断时禁止从残缺的子树推断语义。
  const tree = await send("get-screen-details", { nodeId: args.nodeId, pageId:args.pageId,
    analysisOnly:true,depth:10,maxNodes:500 });
  if ((tree.pageId && tree.pageId!==args.pageId) || (tree.nodeId && tree.nodeId!==args.nodeId))
    throw new Error("Analysis source changed. Inspect the selected frame again.");
  const coverage = {nodes:tree.nodes?.length || 0,...tree.coverage,truncated:!!tree.truncated,
    thumbnailLimit:150,rendered:0,missingIds:[],skippedTargets:0};
  if (tree.truncated) {
    coverage.reason ||= "incomplete-tree";
    return {nodeId:args.nodeId,coverage,suggestedMode:null,backgrounds:[],pairs:[],review:[],controls:[],
      overlayExclude:[],recipe:null};
  }
  if (!tree.nodes?.length || tree.nodes[0].nodeId!==args.nodeId || tree.nodes.length>10000 ||
      tree.nodes.length!==coverage.nodes) throw new Error("Invalid analysis tree.");
  const [root, ...nodes] = tree.nodes;
  const byId = new Map([[root.nodeId,root]]), children = new Map();
  for (const n of nodes) {
    if (!byId.has(n.parentId) || byId.has(n.nodeId)) throw new Error("Inconsistent analysis hierarchy.");
    byId.set(n.nodeId,n);
    if (!children.has(n.parentId)) children.set(n.parentId,[]);
    children.get(n.parentId).push(n);
  }
  let cursor;
  const screens = [], seenScreens = new Set(), cursors = new Set();
  do {
    const page = await send("list-screens", { pageId: args.pageId, cursor, maxScreens: 500, analysisOnly:true });
    if (page.pageErrors?.length || page.pages.some(p=>p.pageId && p.pageId!==args.pageId))
      throw new Error("Page scan incomplete.");
    for (const screen of page.pages.flatMap(p=>p.screens)) {
      if (seenScreens.has(screen.nodeId) || (byId.has(screen.nodeId) && screen.nodeId!==root.nodeId))
        throw new Error("Screen hierarchy changed. Restart analysis.");
      screens.push(screen);
      seenScreens.add(screen.nodeId);
    }
    cursor = page.nextCursor;
    if (cursor && cursors.has(cursor)) throw new Error("Repeated page cursor. Restart analysis.");
    cursors.add(cursor);
  } while (cursor);
  if (!screens.some(s => s.nodeId === root.nodeId)) throw new Error("Screen is not on requested page.");
  const assets = screens.filter(s => s.nodeId !== root.nodeId && (s.sectionId === args.assetSectionId && args.assetSectionId ||
    !args.assetSectionId && s.ancestorPath?.some(a => /切图|素材|assets?|slices?/i.test(a))));
  const rect = root.bounds;
  if (!rect) throw new Error("Screen bounds unavailable.");
  const top = children.get(root.nodeId) || [];
  const backgrounds = [];
  for (const n of top) {
    const b = n.bounds;
    if (n.type !== "RECTANGLE" || n.isMask || !b || b.x > rect.x + 2 || b.y > rect.y + 2 ||
      b.x + b.width < rect.x + rect.width - 2 || b.y + b.height < rect.y + rect.height - 2) break;
    backgrounds.push({ nodeId: n.nodeId, name: n.name, imageFill: n.imageFill, effects: n.effectTypes });
  }
  const pairs = [], candidates = [], review = [], requested = new Set();
  // 按宽度分桶粗筛，避免每个节点都扫描全页素材。相同尺寸的所有竞争项必须一起比较。
  const widths = new Map();
  for (const a of assets) {
    if (!a.bounds || a.bounds.width<=0 || a.bounds.height<=0) continue;
    const width = Math.floor(a.bounds.width);
    if (!widths.has(width)) widths.set(width,[]);
    widths.get(width).push(a);
  }
  for (const n of nodes) {
    if (!["GROUP", "FRAME", "INSTANCE", "COMPONENT"].includes(n.type) || !n.bounds) continue;
    const width = Math.floor(n.bounds.width), options = [];
    for (let offset=-2;offset<=2;offset++) {
      for (const a of widths.get(width+offset) || []) {
        if (similarSize(n.bounds,a.bounds)) options.push(a);
        if (options.length>=coverage.thumbnailLimit) break;
      }
      if (options.length>=coverage.thumbnailLimit) break;
    }
    if (!options.length) continue;
    const additional = [n,...options].filter(a=>!requested.has(a.nodeId));
    if (requested.size+additional.length>coverage.thumbnailLimit) {
      coverage.skippedTargets++;
      review.push({target:n.nodeId,name:n.name,reason:"thumbnail-limit"});
      continue;
    }
    for (const item of additional) requested.add(item.nodeId);
    candidates.push({n,options});
  }
  const ids = [...requested], sources = new Map(assets.map(a=>[a.nodeId,a]));
  const images = new Map();
  // 同尺寸素材始终用相同缩放倍率，避免跨批次抗锯齿差异。
  const scaleFor = id => {
    const b = (sources.get(id) || byId.get(id)).bounds;
    return Math.max(.02, Math.min(1, 512 / Math.max(b.width, b.height)));
  };
  ids.sort((a,b) => scaleFor(b) - scaleFor(a));
  for (let i = 0; i < ids.length;) {
    const scale = scaleFor(ids[i]);
    const batch = ids.slice(i, i + 10).filter(id => scaleFor(id) === scale);
    i += batch.length;
    const r = await send("render-screens", { nodeIds: batch, scale, analysisOnly:true, pageId:args.pageId });
    for (const item of r.items) {
      if (!batch.includes(item.nodeId) || images.has(item.nodeId)) throw new Error("Unexpected match thumbnail.");
      const match = sources.get(item.nodeId) || byId.get(item.nodeId);
      try { images.set(item.nodeId, matchImage(item, match.bounds, scale)); }
      catch { /* 缺图和不可解码的图片都需要人工复核，不能将竞争项静默移除。 */ }
    }
    coverage.missingIds.push(...batch.filter(id=>!images.has(id)));
  }
  coverage.rendered = images.size;
  const layers = [], used = new Set();
  const parents = new Map(nodes.map(n => [n.nodeId, n.parentId]));
  function covered(id) {
    for (let p = parents.get(id); p; p = parents.get(p)) if (used.has(p)) return true;
    return false;
  }
  for (const { n, options } of candidates) {
    const missing = [n,...options].filter(a=>!images.has(a.nodeId));
    if (missing.length) {
      review.push({target:n.nodeId,name:n.name,reason:"missing-thumbnail",missingIds:missing.map(a=>a.nodeId)});
      continue;
    }
    const ranked = options.map(a => ({ nodeId: a.nodeId, name: a.name, sectionId:a.sectionId, ...stateName(a.name),
      distance: Number(Math.min(visualDistance(images.get(n.nodeId).layout, images.get(a.nodeId).layout),
        iconDistance(images.get(n.nodeId).layout, images.get(a.nodeId).layout)).toFixed(2)) }))
      .sort((a,b) => a.distance - b.distance);
    const best = ranked[0];
    const record = { target: n.nodeId, name: n.name, best, alternatives: ranked.slice(1, 4) };
    // 防止「底图」素材吞掉内容，文字摘要不一致必须复核。
    const digest = sources.get(best.nodeId).textDigest || [];
    const texts = [], pending = [n];
    while (pending.length && texts.length<=12) {
      const item = pending.pop();
      if (item.type==="TEXT") {
        const text = (item.text || "").replace(/\s+/g," ").trim();
        if (text) texts.push(text);
      }
      const direct = children.get(item.nodeId) || [];
      for (let i=direct.length-1;i>=0;i--) pending.push(direct[i]);
    }
    const mismatch = texts.length>12 || texts.some(text=>text.length>48) || JSON.stringify(texts)!==JSON.stringify(digest);
    if (mismatch) record.reason = "text-mismatch";
    else if (best.distance > 6) record.reason = "visual-mismatch";
    else if (ranked[1] && ranked[1].distance-best.distance<.45) record.reason = "ambiguous-match";
    else {
      const reason=paintDifference(images.get(n.nodeId),images.get(best.nodeId));
      if (reason) record.reason=reason;
      else {
        record.pixelMatch=true;
        if (covered(n.nodeId)) record.reason="covered";
      }
    }
    if (record.reason) {
      review.push(record);
      continue;
    }
    // 不把不同素材区或组件集的同名状态拼成同一个控件。
    const origin = sources.get(best.nodeId);
    const group = ranked.filter(a => a.key===best.key && a.state && a.sectionId===best.sectionId &&
      sources.get(a.nodeId).assetParentId===origin.assetParentId &&
      sources.get(a.nodeId).componentSet?.nodeId===origin.componentSet?.nodeId);
    const normal = group.find(a => a.state === "normal");
    const alt = group.find(a => a.state === "hover" || a.state === "selected");
    const paired = best.state && best.key && normal && alt && group.length===2 &&
      group.every(a=>JSON.stringify(sources.get(a.nodeId).textDigest || [])===JSON.stringify(digest));
    if (best.state && !paired) {
      review.push({...record,reason:"unconfirmed-state"});
      continue;
    }
    const role = paired ? alt.state === "selected" ? "toggle" : "button"
      : n.interactive && /按钮|关闭|button|close/i.test(best.name) ? "button" : "image";
    if (paired) record.stateEvidence = {normal:normal.nodeId,alternate:alt.nodeId,state:alt.state,sectionId:best.sectionId};
    layers.push({ nodeId: n.nodeId, name: (best.key || best.name || "Image").trim().slice(0,100) || "Image", role,
      sourceId: paired ? normal.nodeId : best.nodeId, stateId: paired ? alt.nodeId : undefined,
      selected: role === "toggle" ? best.state === "selected" : undefined, shared: role === "button" });
    used.add(n.nodeId);
    pairs.push(record);
  }
  // 只有同级选项中恰好一项选中，才建议互斥。
  for (const layer of layers.filter(l => l.role === "toggle")) {
    const parent = parents.get(layer.nodeId);
    const peers = layers.filter(l => l.role === "toggle" && parents.get(l.nodeId) === parent);
    if (peers.length>1 && peers.filter(l=>l.selected).length===1 && parent.length<=120 &&
        peers.every(l=>sources.get(l.sourceId).sectionId===sources.get(layer.sourceId).sectionId))
      layer.group = "Options_" + parent;
  }
  // 只把选中项内与独立角标一致的图形建议给同组，仍由调用者复核是否已经烘入。
  for (const layer of layers.filter(l => l.group && l.selected)) {
    const card = byId.get(layer.nodeId);
    const marks = review.filter(r => r.reason==="covered" && /^(选中|勾选|checkmark)$/i.test(r.best.name) && r.best.distance < 1 &&
      (!r.alternatives.length || r.alternatives[0].distance - r.best.distance >= .45) &&
      isChildOf(r.target, card.nodeId));
    if (marks.length !== 1) continue;
    const mark = byId.get(marks[0].target);
    const x=mark.bounds.x-card.bounds.x, y=mark.bounds.y-card.bounds.y;
    if (x<0 || y<0) continue;
    for (const peer of layers.filter(l => l.group === layer.group)) {
      const state=sources.get(peer.stateId), badge=sources.get(marks[0].best.nodeId);
      if (!similarSize(card.bounds,byId.get(peer.nodeId).bounds) || state.type!=="FRAME" ||
          x+badge.bounds.width>state.bounds.width+1 || y+badge.bounds.height>state.bounds.height+1) continue;
      peer.badge = { sourceId: badge.nodeId, x, y };
    }
  }
  function isChildOf(id, ancestor) {
    for (let p = parents.get(id); p; p = parents.get(p)) if (p === ancestor) return true;
    return false;
  }
  // 轨道和填充一般是同级元素，优先保留原始比例。
  for (const layer of layers) {
    if (!/加载条底|进度条底|track|progress.*background/i.test(layer.name)) continue;
    const track = byId.get(layer.nodeId);
    const parent = byId.get(track.parentId);
    const fills = assets.filter(a => a.bounds && a.sectionId===sources.get(layer.sourceId)?.sectionId &&
      /^(加载条|进度条|fill|progress.*fill)$/i.test(a.name)
      && a.bounds.width <= track.bounds.width && a.bounds.width >= track.bounds.width*.9 && a.bounds.height <= track.bounds.height);
    const siblings = children.get(track.parentId).filter(n => n !== track);
    if (!parent || parent===root || !similarSize(parent.bounds, track.bounds) || siblings.length !== 1 || fills.length !== 1 ||
        Math.abs(siblings[0].bounds?.height - fills[0].bounds.height) > 2 || !siblings[0].bounds ||
        siblings[0].bounds.width > fills[0].bounds.width ||
        layers.some(l => l.nodeId === siblings[0].nodeId || isChildOf(l.nodeId,siblings[0].nodeId))) continue;
    if (layer.role!=="image" || coverage.missingIds.includes(fills[0].nodeId)) continue;
    Object.assign(layer, { role: "slider", name: "Progress", nodeId: parent.nodeId, stateId: fills[0].nodeId,
      value: siblings[0].bounds.width / fills[0].bounds.width });
  }
  // 裁剪框内有单一溢出组时，可直接提取完整内容并用原框高度建立视口。
  for (const n of nodes) {
    const direct = children.get(n.nodeId);
    if (!n.clipsContent || !n.bounds || direct?.length!==1 || covered(n.nodeId) || used.has(n.nodeId)) continue;
    const c = direct[0];
    if (!c.bounds || !["GROUP","FRAME","INSTANCE"].includes(c.type) || c.bounds.height <= n.bounds.height + 2 ||
      Math.abs(c.bounds.width - n.bounds.width) > 2 || Math.abs(c.bounds.y - n.bounds.y) > 1 ||
      layers.some(l => l.nodeId === c.nodeId || isChildOf(l.nodeId, c.nodeId))) continue;
    if (layers.length>=200 || n.bounds.height>32768 || n.bounds.height<=0) {
      review.push({target:c.nodeId,name:n.name,reason:"recipe-limit"});
      continue;
    }
    layers.push({ nodeId: c.nodeId, name: n.name.trim().slice(0,100) || "Scroll", role: "scroll", viewportHeight: n.bounds.height });
    used.add(c.nodeId);
  }
  // 名称只能提供线索，滚动区域需要确认实际内容高度。
  const controls = nodes.filter(n => n.interactive || /按钮|关闭|button|close|slider|进度|滚动|scroll/i.test(n.name))
    .map(n => ({ nodeId: n.nodeId, name: n.name, evidence:n.interactive?"interaction":"name-only", role: /slider|进度/i.test(n.name) ? "slider" :
      /scroll|滚动/i.test(n.name) ? "scroll" : "button" }));
  const suggested = layers.filter(l => l.role!=="image");
  const matched = new Set(suggested.map(l=>l.nodeId));
  const hints = suggested.map(l=>({nodeId:l.nodeId,name:l.name,role:l.role,
    evidence:l.role==="scroll" || l.role==="slider" ? "geometry" : l.stateId ? "state-pair" : "interaction"}))
    .concat(controls.filter(c=>!matched.has(c.nodeId)));
  // 限制大稿返回体，保留完整统计。优先返回有配方依据的控件和需要判断的匹配。
  Object.assign(coverage,{controls:hints.length,review:review.length,controlsOmitted:Math.max(0,hints.length-200),
    reviewOmitted:Math.max(0,review.length-200)});
  review.sort((a,b)=>Number(a.reason==="thumbnail-limit")-Number(b.reason==="thumbnail-limit"));
  const sceneHint = backgrounds.length === 1 && backgrounds[0].imageFill && !backgrounds[0].effects?.length;
  return { suggestedMode: !backgrounds.length ? "panel" : sceneHint && root.clipsContent ? "overlay" : "static",
    nodeId: root.nodeId, assetCount: assets.length, coverage, backgrounds, pairs, review:review.slice(0,200), controls:hints.slice(0,200),
    overlayExclude: backgrounds.filter(b => b.imageFill).map(b => b.nodeId),
    bakeBackgroundThrough: backgrounds.at(-1)?.nodeId, recipe: recipeSchema.parse({layers}) };
}
