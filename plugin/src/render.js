var RENDER_WAIT_MS = 600;

/** 只保留当前图和耗时最长的原稿引用。实际渲染的临时节点会在返回前删除。 */
function setRenderTarget(job,root,kind,owner,source) {
  if (job && job.renderTiming) job.renderTarget = {root:root,kind:kind,owner:owner,source:source};
}

/** 任务结束时只为最慢图片读取一次路径，详情仅放在面板消息外层。 */
function slowestRenderReport(job) {
  if (!job || !job.slowest) return;
  try {
    var best = job.slowest, target = best.target, source = target.source;
    var page = owningPage(target.root);
    if (!page || page !== (job.renderPage || figma.currentPage) ||
        (source && (source.removed || owningPage(source) !== page))) return;
    var owner = sliceTarget({node:target.owner},target.root), layer = owner.details;
    var report = {rootId:target.root.id,kind:target.kind,index:best.index,ms:best.ms,
      owner:{id:target.owner.id,name:layer.name},parents:layer.parents,moreParents:layer.moreParents};
    if (page !== figma.currentPage) report.pageName = sliceLabel(page.name,48);
    if (source) report.source = {id:source.id,name:sliceLabel(source.name || source.type,80)};
    prepareRenderView(job,target,owner.lineage,page,report);
    return report;
  } catch (ignored) {
    // 节点在导出期间被移走或删除时，放弃附加信息，保留原始导出结果。
    return;
  }
}

/** 沙箱只通知阶段变化，计时留给面板。通知失败不能影响渲染结果或副本清理。 */
function postRenderWait(job,wait,phase) {
  try {
    figma.ui.postMessage({type:"export-wait",requestId:job.requestId,agent:job.agent,
      sequence:++job.waitSequence,phase:phase,startedAt:wait.startedAt,index:job.assets+1,
      renderMs:wait.renderMs,cancelled:job.cancelled});
  } catch (ignored) {}
}

function showRenderWait(job,wait) {
  if (activeExport !== job || job.wait !== wait || wait.shown && wait.cancelled === job.cancelled) return;
  wait.shown = true;
  wait.cancelled = job.cancelled;
  postRenderWait(job,wait,"render");
}

/** 只监测导出任务。缩略图和旧面板都沿用原生调用，短耗时切图不逐张发消息。 */
async function exportNodePng(node, scale, absoluteBounds) {
  if (!node || typeof node.exportAsync !== "function") {
    throw new Error(t("unsupportedPng").replace("{0}", node && node.name ? node.name : t("unknown")));
  }

  var settings = {format:"PNG",constraint:{type:"SCALE",value:scale}};
  if (absoluteBounds) settings.useAbsoluteBounds = true;
  var job = activeExport;
  checkExport(job);
  if (!job || !job.renderTiming) return await node.exportAsync(settings);

  // 桌面宿主可能到 PNG 返回时才调度沙箱计时器。百万像素起先通知面板，再进入原生调用。
  var large = node.width * node.height * scale * scale >= 1024 * 1024;
  var wait = job.wait = {startedAt:Date.now()}, timer;
  if (large) showRenderWait(job,wait);
  else timer = setTimeout(function () { showRenderWait(job,wait); },RENDER_WAIT_MS);
  try {
    var bytes = await node.exportAsync(settings);
    return bytes;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    wait.renderMs = Math.max(0,Date.now()-wait.startedAt);
    // 包含已返回 PNG 后收到的取消。用严格大于保留首张并列项，不计失败的原生调用。
    if (bytes && job.renderTarget && (!job.slowest || wait.renderMs > job.slowest.ms))
      job.slowest = {target:job.renderTarget,index:job.assets+1,ms:wait.renderMs};
    if (wait.renderMs >= RENDER_WAIT_MS) showRenderWait(job,wait);
    try {
      // 原生调用失败也要处理排队的停止消息，避免缺字等回退路径抢先启动第二次渲染。
      if (wait.shown) await yieldExport(job);
    } finally {
      job.wait = null;
      job.showCleanup = wait.shown;
      if (wait.shown) {
        job.lastProgress = 0;
        postRenderWait(job,wait,"end");
      }
    }
  }
}

/** 删除是同步操作。仅在慢渲染或取消后提示，并且必须在真正删除前通知面板。 */
function removeExportCopies(frame, child) {
  var job = activeExport;
  if (!job || !job.renderTiming || !(job.showCleanup || job.cancelled)) return deleteExportCopies(frame,child);
  var wait = {startedAt:Date.now()};
  postRenderWait(job,wait,"cleanup");
  try {
    deleteExportCopies(frame,child);
  } finally {
    postRenderWait(job,wait,"end");
  }
}

/** 只清理本次渲染持有的副本。某个节点删除失败时仍尝试其余节点，最后统一报告。 */
function deleteExportCopies(frame, child) {
  var remaining = [];
  function removeCopy(node) {
    var id;
    try {
      if (node.removed) return;
      id = node.id;
      node.remove();
      if (node.removed !== false) return;
    } catch (error) {
      // 宿主有时在删除完成后才抛错，已移除的节点不再重复操作。
      try { if (node.removed) return; } catch (ignored) {}
    }
    remaining.push(id || "?");
  }

  // 挂接失败时子副本可能仍在原父级。先记录归属，删除画板后不能再依赖 parent。
  var attached = false;
  if (child) {
    try {
      var owner = !child.removed && child.parent;
      attached = owner && (owner === frame || (frame.id && owner.id === frame.id));
    } catch (ignored) {}
  }
  removeCopy(frame);
  if (child && (!attached || remaining.length)) removeCopy(child);
  if (remaining.length) {
    var failure = new Error(tf("cleanupFailed",remaining.join(", ")));
    failure.cleanupIds = remaining;
    throw failure;
  }
}

async function exportNodePngWithHiddenDescendants(node, hiddenDescendantPaths, scale, disableBackgroundBlur, transparent, cloneInfo) {
  var clone = node.clone();
  try {
    figma.currentPage.appendChild(clone);
    clone.x = node.x;
    clone.y = node.y;
    if (transparent) clone.fills = [];
    if (cloneInfo && cloneInfo.maskType) {
      // 只修改临时副本。按普通切图输出 Alpha 或亮度，矢量模式只交付轮廓。
      clone.isMask = false;
      clone.blendMode = "NORMAL";
      if (cloneInfo.maskType === "VECTOR") {
        clone.opacity = 1;
        clone.effects = [];
        clone.strokes = [];
        clone.fills = [{type:"SOLID",color:{r:1,g:1,b:1}}];
      }
    }
    if (cloneInfo && cloneInfo.separateOpacity) clone.opacity = 1;
    if (cloneInfo && cloneInfo.blendMode) clone.blendMode = "NORMAL";
    if (disableBackgroundBlur) {
      disableBackgroundBlurEffects(clone);
    }
    var childLists = new Map();
    for (var i = 0; i < hiddenDescendantPaths.length; i++) {
      var target = findNodeByChildPath(clone, hiddenDescendantPaths[i],childLists);
      if (target) {
        setNodeInvisibleForExport(target);
      }
    }

    // 原节点的阴影可能被上层 Frame 裁去，独立副本在页面上导出时会恢复完整画布。
    if (cloneInfo && clone.absoluteRenderBounds && clone.absoluteBoundingBox && node.absoluteBoundingBox) {
      var layout = clone.absoluteBoundingBox, render = clone.absoluteRenderBounds;
      cloneInfo.bounds = { x: node.absoluteBoundingBox.x + Math.floor(render.x) - layout.x,
        y: node.absoluteBoundingBox.y + Math.floor(render.y) - layout.y,
        width: Math.ceil(render.x + render.width) - Math.floor(render.x),
        height: Math.ceil(render.y + render.height) - Math.floor(render.y) };
    }
    return await exportNodePng(clone, scale);
  } finally {
    removeExportCopies(clone);
  }
}

// 文字行高和多边形轮廓常带小数。只移动副本，按画框像素网格取整，避免消费端再次缩放。
async function exportAlignedLeaf(node, rootBounds, scale, info) {
  var b = node.absoluteRenderBounds, m = node.absoluteTransform;
  if (!b || !m || !node.clone || !figma.createFrame || ["TEXT","VECTOR","INSTANCE","POLYGON","STAR"].indexOf(node.type)<0 ||
      hasEffects(node) || node.isMask || owningPage(node) !== figma.currentPage ||
      (node.blendMode && node.blendMode !== "NORMAL" && node.blendMode !== "PASS_THROUGH")) return null;
  var x = (b.x - rootBounds.x) * scale, y = (b.y - rootBounds.y) * scale;
  var right = x + b.width * scale, bottom = y + b.height * scale;
  if ([x,y,right,bottom].every(function (v) { return Math.abs(v - Math.round(v)) < .001; })) return null;
  var width = Math.ceil(right) - Math.floor(x), height = Math.ceil(bottom) - Math.floor(y);
  if (width < 1 || height < 1 || width > 4096 || height > 4096 || width * height > 4194304) return null;
  var box = { x:rootBounds.x + Math.floor(x) / scale, y:rootBounds.y + Math.floor(y) / scale,
    width:width / scale, height:height / scale };
  var frame = figma.createFrame(), copy;
  try {
    frame.fills = [];
    frame.clipsContent = true;
    frame.resize(box.width,box.height);
    copy = node.clone();
    frame.appendChild(copy);
    copy.relativeTransform = [[m[0][0],m[0][1],m[0][2]-box.x],[m[1][0],m[1][1],m[1][2]-box.y]];
    var bytes = await exportNodePng(frame,scale,true);
    var size = readPngSize(bytes);
    if (!size || size.width !== width || size.height !== height) return null;
    info.bounds = box;
    return bytes;
  } catch (error) {
    // 部分宿主不允许移动嵌套实例或带缺失字体的副本。清理后仍可走原生导出。
    if ((node.type === "TEXT" && node.hasMissingFont) || node.type === "INSTANCE") return null;
    throw error;
  } finally {
    removeExportCopies(frame,copy);
  }
}
