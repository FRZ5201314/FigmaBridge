/** 在原生渲染前确定可见节点规模。超限时不生成参考图、切片或临时副本。 */
function checkExportSize(root,textNodes,orderedNodes) {
  var stack = [root], count = 0;
  // 隐藏的选区根仍沿用原有计数规则，字体检查跳过整棵隐藏子树。
  if (textNodes && root.visible === false) textNodes = null;
  while (stack.length) {
    var node = stack.pop();
    count++;
    if (textNodes && node.type === "TEXT") textNodes.push(node);
    if (orderedNodes) orderedNodes.push(node);
    var children = getChildren(node);
    for (var i = 0; i < children.length; i++) {
      // 图片明细按原稿顺序从父到子，已有文字预检仍自行反向读取叶节点。
      var child = children[orderedNodes ? children.length-1-i : i];
      if (child.visible === false) continue;
      stack.push(child);
      if (count + stack.length > 10000) {
        var error = new Error(currentLanguage === "zh" ? "超过 10,000 个可见节点。请选择较小的子树分别导出。" :
          "More than 10000 visible nodes. Select smaller subtrees and export separately.");
        error.code = "node-limit";
        throw error;
      }
    }
  }
  // 同时收集图片和文字时，保留字体预检所需的逆序，避免同数量分组换位。
  if (orderedNodes && textNodes) textNodes.reverse();
  return count;
}

/** 图层检查按当前结果重新分页，修复问题后允许落回最后一页。 */
function reportPage(result,page,count,size) {
  size = size || 20;
  result.pages = Math.max(1,Math.ceil(count/size));
  result.page = Math.min(page,result.pages-1);
  result.start = result.page*size;
  return Math.min(count,result.start+size);
}

// 多选预检逐项显示跳过原因，错误码不依赖面板语言。
function estimateError(code) {
  var error = new Error(t(code));
  error.code = code;
  return error;
}

/** 预检与正式导出都按当前原稿重新计算，禁止沿用过期选区或切图列表。 */
function exportScope(root,options,textNodes,imageNodes) {
  var rootBounds = getRootBounds(root);
  if (!rootBounds) {
    throw estimateError("noBounds");
  }
  var count = checkExportSize(root,textNodes,imageNodes);

  var scale = clampNumber(options.scale, DEFAULT_SCALE, 0.01, MAX_SCALE);
  var mode = options.mode || "markedThenAuto";
  // 画框内对照必须由原稿在原位置渲染，隐藏背景的配方需要移动副本，不能混用。
  var frameReference = options.frameReference === true;
  if (frameReference && (root.type !== "FRAME" || mode === "noReference" ||
      (options.recipe && options.recipe.exclude && options.recipe.exclude.length)))
    throw estimateError("frameReferenceScope");
  var containerStrategy = options.containerStrategy || "auto";
  var independent = containerStrategy === "independent";
  if (independent && (options.recipe || options.bakeBackgroundThrough ||
      (mode !== "markedThenAuto" && mode !== "noReference"))) {
    throw new Error("Independent groups require automatic slicing without a recipe or baked background.");
  }
  return {rootBounds:rootBounds,count:count,mode:mode,scale:scale,strategy:containerStrategy,
    independent:independent,frameReference:frameReference};
}

function planExportSlices(root,scope,options,recipe) {
  var mode = scope.mode, containerStrategy = scope.strategy;
  // 无参考图仍然导出普通切图，只有纯参考图模式才跳过图层。
  var paths = new Map(), masked = new Set();
  var nodes = recipe ? recipe.nodes : scope.independent ? collectIndependentSlices(root, paths, masked) : mode === "referenceOnly"
    ? []
    : collectImportableNodes(root, mode, containerStrategy);
  var composite = planStaticBackground(root, nodes, options.bakeBackgroundThrough, mode);
  var capture = options.backdrop !== "separate";
  // 有背景模糊时，在脱离原始上下文的副本上合并会丢失背后的颜色。
  if (capture && composite && composite.hasBlur) {
    throw new Error("Background blur needs its original context. Omit bakeBackgroundThrough to keep separate foreground and blur layers.");
  }
  if (composite) {
    nodes = composite.nodes;
  }
  var selectedMap = toNodeMap(nodes);
  return {root:root,nodes:nodes,selectedMap:selectedMap,composite:composite,capture:capture,paths:paths,masked:masked};
}

function sliceHiddenPaths(plan,node,rule) {
  if (rule) return rule.hidden;
  if (plan.composite && node === plan.root) return plan.composite.hiddenPaths;
  return collectNearestSelectedDescendantPaths(node,plan.selectedMap);
}

/** 按像素体积取前几张切图。相同时保留绘制顺序，避免为一万层创建排序副本。 */
function recordLargeSlice(ranking,node,kind,width,height,rgbaBytes,owner) {
  var rows = ranking.rows, i = rows.length;
  if (i === ranking.limit && rows[i-1].rgbaBytes >= rgbaBytes) return;
  while (i && rows[i-1].rgbaBytes < rgbaBytes) i--;
  // 替换图及控件状态图可能来自其他 Frame。排名按实际图片计算，仍保留交付图层。
  rows.splice(i,0,{node:node,owner:owner || node,kind:kind,width:width,height:height,rgbaBytes:rgbaBytes});
  if (rows.length > ranking.limit) rows.pop();
}

/** 只读估算位图像素。按每像素四字节统计，不预测 PNG 压缩率或进程峰值。 */
function estimateExport(root,scope,options,recipe,ranking) {
  var plan = planExportSlices(root,scope,options,recipe);
  var lower = Math.max(0.01,Number((scope.scale/2).toFixed(4)));
  var result = {nodes:scope.count,scale:scope.scale,reference:scope.mode !== "noReference",
    layers:0,states:0,assets:0,rgbaBytes:0,referenceRgbaBytes:0,largest:null,
    reduced:lower < scope.scale ? {scale:lower,rgbaBytes:0} : null};

  function measure(node,kind,hiddenPaths,bounds,owner) {
    // 未裁剪的容器需要计算子层溢出，独立切出的内容不再计入底图。
    var hidden = hiddenPaths && hiddenPaths.length ? collectHiddenNodeIds(node,hiddenPaths) : null;
    var b = bounds || computeExportBounds(node,hidden) || getSliceBounds(node);
    if (!b || !isFinite(b.width) || !isFinite(b.height)) throw estimateError("noBounds");
    var width = Math.ceil(b.width * scope.scale), height = Math.ceil(b.height * scope.scale);
    var bytes = width * height * 4;
    if (!result.largest || bytes > result.largest.rgbaBytes)
      result.largest = {kind:kind,width:width,height:height,rgbaBytes:bytes};
    result.assets++;
    result.rgbaBytes += bytes;
    if (kind === "reference") result.referenceRgbaBytes = bytes;
    else if (ranking) recordLargeSlice(ranking,node,kind,width,height,bytes,owner);
    // 对每张图分别向上取整，小图降倍率后仍至少占一个像素。
    if (result.reduced) result.reduced.rgbaBytes += Math.ceil(b.width*lower) * Math.ceil(b.height*lower) * 4;
  }
  if (scope.frameReference) result.frameReference = true;
  if (result.reference) measure(root,"reference",recipe && recipe.exclude,scope.frameReference ? scope.rootBounds : null);
  for (var i = 0; i < plan.nodes.length; i++) {
    var node = plan.nodes[i], rule = recipe && recipe.rules[node.id];
    var bounds = getSliceBounds(node);
    if (!bounds) continue;
    if (rule && rule.source) measure(rule.source,"slice",null,null,node);
    else if (shouldIncludeChildrenInExportBounds(node)) measure(node,"slice",sliceHiddenPaths(plan,node,rule));
    else measure(node,"slice",null,bounds);
    result.layers++;
    if (rule && rule.state) {
      measure(rule.state,"state",null,null,node);
      result.states++;
    }
  }
  if (!result.assets) throw estimateError("emptyExport");
  return result;
}

/** 预检只读当前单选，不接受面板指定的外部素材或配方。 */
function previewSelectedExport(message) {
  var reply = {type:"export-preview",requestId:message.requestId,nodeId:message.nodeId};
  var previous = sliceView;
  var fontsOpen = Number.isSafeInteger(message.fontPage) && message.fontPage >= 0;
  var slicesOpen = !fontsOpen && message.includeSlices === true;
  var kind = fontsOpen ? "fonts" : slicesOpen ? "slices" : null;
  sliceView = null;
  try {
    var root = selectedExportRoot(message);
    // 刷新失败仍能还原用户的视图，但旧列表不再允许定位。
    if (kind && sameSliceView(previous,root) && previous.kind === kind) {
      previous.requestId = message.requestId;
      previous.targets = [];
      sliceView = previous;
    } else if (!kind && previous && previous.kind === "images" && sameSliceView(previous,root)) {
      // 切换语言会同时刷新首页估算和图片明细，两者有独立的请求号。
      sliceView = previous;
    }
    if (manualBusy || agentBusy) throw new Error(t("previewBusy"));
    var fontQuery = fontsOpen ? fontReportQuery(message,sliceView) : null;
    var options = {mode:message.mode,scale:message.scale,containerStrategy:message.containerStrategy,
      backdrop:message.backdrop,frameReference:message.frameReference};
    var textNodes = [], scope = exportScope(root,options,textNodes);
    var ranking = slicesOpen ? {limit:10,rows:[]} : null;
    reply.estimate = estimateExport(root,scope,options,null,ranking);
    var targets = [];
    if (ranking) {
      targets = ranking.rows.map(function (row) { return sliceTarget(row,root); });
      reply.slices = targets.map(function (item) { return item.details; });
    }
    // 字体提示只供本地预检面板使用，不写入估算数据或设计包。
    if (textNodes.length || (fontQuery && (fontQuery.groups || fontQuery.filter)))
      reply.fonts = previewTextFonts(root,textNodes,fontQuery,targets);
    if (slicesOpen || fontsOpen) {
      // 明细刷新和翻页只替换当前行，首次定位前的视图一直保留到还原或退出。
      sliceView = {rootId:root.id,documentId:documentIdentity(),pageId:figma.currentPage.id,
        requestId:message.requestId,options:options,targets:targets,kind:kind,
        fontChoices:fontQuery && fontQuery.choices,
        origin:sliceView ? sliceView.origin : null};
    }
  } catch (error) {
    delete reply.estimate;
    reply.error = error && error.message ? error.message : String(error);
  }
  if (slicesOpen || fontsOpen) reply.canRestore = !!(sliceView && sliceView.origin);
  figma.ui.postMessage(reply);
}
