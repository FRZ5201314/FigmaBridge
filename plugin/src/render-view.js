// 仅保存最近一次结果的原稿和可选素材。面板没有指定任意节点或切换页面的入口。
var renderView = null, renderViewSequence = 0;

/** 定位依据只在沙箱内保留。AI 指定的导出根可能与原选区不同。 */
function prepareRenderView(job,target,lineage,page,report) {
  if (job.viewInvalid || page !== figma.currentPage || !figma.viewport) return;
  try {
    var selected = page.selection.map(function (node) { return node.id; });
    if (!job.agent && (selected.length !== 1 || selected[0] !== target.root.id)) return;
    // 沿用已读取的图层路径，再补齐导出根之上的父级。素材可能在导出根之外。
    var ownerPath = lineage.slice(0,-1).concat(nodeLineage(target.root,page));
    renderView = {id:++renderViewSequence,turn:0,documentId:documentIdentity(),pageId:page.id,selected:selected,
      owner:{node:target.owner,path:ownerPath},
      source:target.source ? {node:target.source,path:nodeLineage(target.source,page)} : null};
    report.viewId = renderView.id;
  } catch (ignored) {
    // 定位不可用不影响导出和耗时展示。
    renderView = null;
  }
}

function sameRenderScope(view,page) {
  if (page.id !== view.pageId || documentIdentity() !== view.documentId) return false;
  var current = page.selection;
  return current.length === view.selected.length && current.every(function (node,i) {
    return node.id === view.selected[i];
  });
}

function matchesRenderLayer(entry,page) {
  try {
    return entry && !entry.node.removed && sameLineage(entry.path,nodeLineage(entry.node,page));
  } catch (ignored) { return false; }
}

/** 只移动当前页视口。原稿失效后仍可还原视图，选区或文档变化后则放弃旧位置。 */
function handleRenderView(message) {
  var view = renderView, action = message.action;
  var reply = {type:"render-view-result",viewId:message.viewId,turn:message.turn};
  if (!view || view.id !== message.viewId) {
    reply.error = "expired";
    figma.ui.postMessage(reply);
    return;
  }
  if (!Number.isSafeInteger(message.turn) || message.turn <= view.turn) return;
  view.turn = message.turn;
  try {
    var page = figma.currentPage;
    if (!sameRenderScope(view,page)) {
      renderView = null;
      reply.error = "expired";
    } else if (manualBusy || agentBusy || sliceView) {
      reply.error = "busy";
    } else if (action === "restore") {
      restoreViewport(view);
    } else if (action !== "owner" && action !== "source") {
      reply.error = "unavailable";
    } else if (!matchesRenderLayer(view.owner,page)) {
      reply.error = "owner";
    } else if (action === "source" && !matchesRenderLayer(view.source,page)) {
      reply.error = "source";
    } else {
      focusViewport(view,view[action].node);
    }
  } catch (error) {
    reply.error = "unavailable";
  }
  reply.canRestore = !!(renderView && view.origin);
  figma.ui.postMessage(reply);
}
