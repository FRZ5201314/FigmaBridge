// 选区快照仅留在本地沙箱。切换文件、页面或选区后旧版本失效。
var multiScope = null, multiVersion = 0;

function sameMultiSelection(scope,selection) {
  if (!scope || !selection || scope.ids.length!==selection.length ||
      scope.pageId!==figma.currentPage.id || scope.documentId!==documentIdentity()) return false;
  for (var i=0; i<selection.length; i++) {
    // Figma 节点身份固定。先比较对象，避免在每一批重复跨宿主读取整个选区的 ID。
    if (scope.roots[i]!==selection[i] && scope.ids[i]!==selection[i].id) return false;
  }
  return true;
}

/** 语言切换和普通刷新允许保留检查。即使重新选中相同数量的图层，也不能沿用旧任务。 */
function rememberMultiSelection(selection,changed) {
  if (!selection || selection.length<2) {
    multiScope = null;
    return;
  }
  if (!changed && sameMultiSelection(multiScope,selection)) return multiScope.version;
  var ids = [], first = new Map();
  for (var i=0; i<selection.length; i++) {
    var id = selection[i].id;
    ids.push(id);
    if (!first.has(id)) first.set(id,i);
  }
  multiScope = {version:++multiVersion,pageId:figma.currentPage.id,documentId:documentIdentity(),
    roots:selection.slice(),ids:ids,first:first};
  return multiScope.version;
}

function multiSkipReason(node,index,scope) {
  if (!isScreenNode(node)) return "unsupported";
  if (scope.first.get(node.id)!==index) return "duplicate";
  // 外层画面涵盖其内部的已选画面。普通组选中时不阻止其中的独立画面参与估算。
  var current = node;
  while (current && current.type!=="PAGE") {
    if (current.removed) return "unavailable";
    if (current.visible===false) return "hidden";
    if (current!==node && isScreenNode(current) && scope.first.has(current.id)) return "nested";
    current = current.parent;
  }
  return current===figma.currentPage ? null : "unavailable";
}

/** 逐项沿用单选预检的切图规则，不渲染、不查字体和图片引用，不读取非画面图层的名称。 */
function multiPreviewRow(node,index,scope,options) {
  var row = {};
  try {
    var skip = multiSkipReason(node,index,scope);
    row.nodeType = node.type;
    if (isScreenNode(node) && skip!=="unavailable") {
      row.name = sliceLabel(node.name || node.type,80);
      row.id = node.id;
    }
    if (skip) row.skip = skip;
    else {
      var estimate = estimateExport(node,exportScope(node,options),options);
      if (!Number.isSafeInteger(estimate.rgbaBytes) || estimate.rgbaBytes<=0) row.skip = "unavailable";
      else {
        row.nodes = estimate.nodes;
        row.layers = estimate.layers;
        row.reference = estimate.reference;
        row.rgbaBytes = estimate.rgbaBytes;
      }
    }
  } catch (error) {
    // 原生异常可能带有私有内容。单项失败仅传固定原因，不阻塞后续画面。
    var code = error && error.code;
    row.skip = code==="node-limit" || code==="noBounds" || code==="emptyExport" ? code : "unavailable";
  }
  return row;
}

/** 由本地面板逐批拉取。每批最多 20 项，耗时较长时在当前画面后交还控制权。 */
function previewMultiple(message) {
  var offset = message.offset, scope = multiScope;
  if (!Number.isSafeInteger(message.requestId) || !Number.isSafeInteger(offset) || offset<0) return;
  var reply = {type:"multiple-preview",requestId:message.requestId,selectionVersion:message.selectionVersion,offset:offset};
  try {
    var selection = figma.currentPage.selection;
    if (!scope || scope.version!==message.selectionVersion || !sameMultiSelection(scope,selection) || offset>=selection.length)
      reply.error = "selection";
    else if (manualBusy || agentBusy || (pendingBatch && pendingBatch.plan.expiresAt>Date.now())) reply.error = "busy";
    else if (!Number.isFinite(message.scale) || message.scale<0.01 || message.scale>4) reply.error = "scale";
    else {
      var options = {mode:message.mode,scale:message.scale,containerStrategy:message.containerStrategy,backdrop:message.backdrop};
      var start = Date.now(), end = Math.min(selection.length,offset+20);
      reply.rows = [];
      for (var i=offset; i<end; i++) {
        reply.rows.push(multiPreviewRow(selection[i],i,scope,options));
        if (Date.now()-start>=12) break;
      }
    }
  } catch (_) { reply.error = "selection"; }
  figma.ui.postMessage(reply);
}
