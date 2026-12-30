// 无持久文件身份时只在本次插件会话内复用来源。
var sessionDocumentId = "session-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
function documentIdentity() {
  var key = getFileKey();
  return key && key !== "figma-local-file" ? key : sessionDocumentId;
}

/** 仅在请求时读取当前选区，避免切换页面后沿用之前的图层。 */
function selectionSnapshot() {
  return { access:{exportAllowed:exportAllowed,editNodeId:editScope ? editScope.nodeId : "",
      creationApproved:!!(pendingCreation && pendingCreation.approved && pendingCreation.plan.expiresAt > Date.now()),
      adjustmentApproved:!!(pendingAdjustment && pendingAdjustment.approved && pendingAdjustment.plan.expiresAt > Date.now()),
      batchApproved:!!(pendingBatch && pendingBatch.approved && pendingBatch.plan.expiresAt > Date.now())},
    documentId: documentIdentity(), pageId: figma.currentPage.id,
    nodes: (figma.currentPage.selection || []).map(function (node) {
      return { id:node.id, name:node.name, type:node.type, bounds:getRootBounds(node) };
    }) };
}

/** 详情和导出共用原生布局字段。容器本身也可能是上一级的自适应子项。 */
function readLayout(node, item, parentMode) {
  function copy(target, fields) {
    fields.forEach(function (field) {
      var value = node[field];
      if (value !== undefined && value !== figma.mixed) target[field] = value;
    });
  }
  var mode = node.layoutMode;
  if (mode) {
    // 保留早期设计包的间距和四边内边距键名。
    var layout = {mode:mode,gap:node.itemSpacing,top:node.paddingTop,right:node.paddingRight,
      bottom:node.paddingBottom,left:node.paddingLeft};
    if (mode !== "NONE") copy(layout,["strokesIncludedInLayout","itemReverseZIndex"]);
    if (mode === "HORIZONTAL" || mode === "VERTICAL") {
      copy(layout,["layoutWrap","primaryAxisSizingMode","counterAxisSizingMode","primaryAxisAlignItems",
        "counterAxisAlignItems","counterAxisAlignContent","counterAxisSpacing"]);
    } else if (mode === "GRID") {
      copy(layout,["gridRowCount","gridColumnCount","gridRowGap","gridColumnGap","gridRowSizes",
        "gridColumnSizes","gridAutoTracks","gridItemsPositioning"]);
    }
    item.layout = layout;
  }
  var sizing = {};
  copy(sizing,["layoutSizingHorizontal","layoutSizingVertical","minWidth","maxWidth","minHeight","maxHeight"]);
  if (parentMode && parentMode !== "NONE") {
    copy(sizing,["layoutPositioning"]);
    // 绝对定位不参与父容器分配，也不能按网格单元读取行列。
    if (sizing.layoutPositioning !== "ABSOLUTE") {
      if (parentMode === "GRID") copy(sizing,["gridRowAnchorIndex","gridColumnAnchorIndex","gridRowSpan",
        "gridColumnSpan","gridChildHorizontalAlign","gridChildVerticalAlign"]);
      else copy(sizing,["layoutGrow","layoutAlign"]);
    }
  }
  if (Object.keys(sizing).length) item.layoutItem = sizing;
}

function includeNodeMetadata(options) {
  return options.includeDesignSystem === true || options.includeComponents === true || options.includePrototype === true;
}

/** 只使用本次遍历已收集的节点，避免详情截断后再次遍历整棵子树。 */
async function attachNodeMetadata(result,sources,options,componentCache,preview,job) {
  if (options.includePrototype === true) result.prototype = readPrototype(sources);
  if (options.includeDesignSystem === true) {
    result.designSystem = await readDesignSystem(sources,preview,job && function () { return job.cancelled; },job);
    checkExport(job);
  }
  if (options.includeComponents === true) result.components = await readComponents(sources,componentCache,preview,job);
  checkExport(job);
}

/** 原始可见节点树与切图各自保存，父节点先于子节点。 */
async function buildDesign(root, design, assets, time, separateOpacity, options, componentCache,job) {
  var page = owningPage(root);
  if (!page) throw new Error("Cannot determine the source page.");
  var nodes = [], sources = [], withMetadata = includeNodeMetadata(options);
  // 栈只保留各级的子列表及游标。按原有先父后子的顺序分批读取，不为每个叶节点分配 Promise。
  var stack = [{children:[root],next:0,id:"",mode:root.parent && root.parent.layoutMode}];
  while (stack.length) {
    var parent = stack[stack.length-1];
    if (parent.next === parent.children.length) {
      stack.pop();
      continue;
    }
    var node = parent.children[parent.next++];
    if (node !== root && node.visible === false) continue;
    if (nodes.length >= 10000) throw new Error("Select a smaller subtree (10000 nodes maximum).");
    if (needsExportYield(job,nodes.length)) await yieldExport(job);
    var item = { id:node.id, parentId:parent.id, name:node.name || "", type:node.type,
      visible:node.visible !== false, bounds:getRootBounds(node), opacity:node.opacity, blendMode:node.blendMode,
      constraints:node.constraints, clipsContent:node.clipsContent, isMask:node.isMask,
      variants:node.variantProperties, transform:node.relativeTransform };
    readLayout(node,item,parent.mode);
    if (node.isMask && node.maskType) item.maskType = node.maskType;
    if (node.type === "TEXT") item.text = createTextDto(node);
    // 混合样式不强行归一化。图片填充只保留描述，像素通过 assets 交付。
    var fills = node.fills, effects = node.effects;
    if (Array.isArray(fills)) item.fills = fills;
    if (Array.isArray(effects)) item.effects = effects;
    nodes.push(item);
    if (nodes[0].visible) appendEffectDiagnostic(node,item,design.effectDiagnostics);
    if (withMetadata) sources.push(node);
    var children = getChildren(node);
    if (children.length) stack.push({children:children,next:0,id:item.id,mode:item.layout && item.layout.mode});
  }
  var pkg = {format:"figma-bridge.design", version:1, exportedAt:time,
    source:{documentId:documentIdentity(),pageId:page.id,nodeId:root.id}, nodes:nodes,
    applyRootOpacity:!!separateOpacity, design:design, assets:assets};
  await attachNodeMetadata(pkg,sources,options,componentCache,false,job);
  checkExport(job);
  if (job && job.sentImages) return checkDesignStructure(pkg,function (asset) {
    return job.sentImages.has(asset);
  });
  return validateDesign(pkg);
}
