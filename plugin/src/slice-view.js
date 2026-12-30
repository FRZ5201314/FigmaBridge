// 只在对应明细打开期间保存定位依据。导出根节点始终由原选区决定。
var sliceView = null;

function sliceLabel(name,limit) {
  if (name.length <= limit) return name;
  return name.slice(0,limit-1).replace(/[\uD800-\uDBFF]$/,"") + "…";
}

/** 保留从图层到指定根节点的完整 ID 和原名。不能用面板上截断的路径复核定位。 */
function nodeLineage(node,root,parents) {
  var current = node, lineage = [];
  while (current && current.id !== root.id && current.type !== "PAGE") {
    if (current.removed) throw new Error(t("selectExport"));
    if (parents && lineage.length && parents.length < 3) parents.unshift(sliceLabel(current.name || current.type,36));
    lineage.push([current.id,current.name]);
    current = current.parent;
  }
  if (!current || current.id !== root.id || root.removed) throw new Error(t("selectExport"));
  lineage.push([root.id,root.name]);
  return lineage;
}

function sameLineage(before,after) {
  if (before.length !== after.length) return false;
  for (var i=0; i<before.length; i++) {
    if (before[i][0] !== after[i][0] || before[i][1] !== after[i][1]) return false;
  }
  return true;
}

/** 仅对上榜项追溯到选区根。完整身份留在沙箱，面板最多展示最近三级父级。 */
function sliceTarget(row,root) {
  var node = row.node, parents = [], lineage = nodeLineage(node,root,parents);
  var details = {name:sliceLabel(node.name || node.type,80),parents:parents,isRoot:node.id === root.id,
    moreParents:lineage.length > parents.length+2,width:row.width,height:row.height,rgbaBytes:row.rgbaBytes};
  return {lineage:lineage,details:details};
}

function sameSliceView(view,root) {
  return view && root && root.id === view.rootId && figma.currentPage.id === view.pageId &&
    documentIdentity() === view.documentId;
}

/** 字体和图片共用原稿层级复核。按完整 ID 逐级查找，同名项重排不会改变定位目标。 */
function findPreviewLayer(view,root,index) {
  if (!Number.isInteger(index) || index < 0 || index >= view.targets.length) return null;
  var target = view.targets[index], node = root;
  if (!target) return null;
  for (var i=target.lineage.length-1; i>=0; i--) {
    var step = target.lineage[i];
    if (node.removed || node.visible === false || node.id !== step[0] || node.name !== step[1]) return null;
    if (!i) break;
    var id = target.lineage[i-1][0];
    var next = getChildren(node).find(function (child) { return child.id === id; });
    if (!next || next.parent !== node) return null;
    node = next;
  }
  return owningPage(node) === figma.currentPage ? node : null;
}

function focusViewport(view,node) {
  if (!view.origin) view.origin = {center:figma.viewport.center,zoom:figma.viewport.zoom};
  figma.viewport.scrollAndZoomIntoView([node]);
}

function restoreViewport(view) {
  if (!view.origin) return;
  figma.viewport.zoom = view.origin.zoom;
  figma.viewport.center = view.origin.center;
  view.origin = null;
}

/** 实时复核切图范围及排序。图层变化后不能按旧序号跳到其他图层。 */
function findPreviewSlice(view,root,index) {
  if (!Number.isInteger(index) || index < 0 || index >= view.targets.length) return null;
  var ranking = {limit:10,rows:[]};
  estimateExport(root,exportScope(root,view.options),view.options,null,ranking);
  var row = ranking.rows[index];
  if (!row) return null;
  var expected = view.targets[index], current = sliceTarget(row,root);
  if (current.details.width !== expected.details.width || current.details.height !== expected.details.height ||
      !sameLineage(expected.lineage,current.lineage) || owningPage(row.node) !== figma.currentPage) return null;
  return row.node;
}

/** 定位和按行复制共用范围复核。只有定位能移动视口，始终保留原选区。 */
function handleSliceView(message,layer) {
  var view = sliceView, kind = layer+"s";
  var copying = message.type === "copy-"+layer+"-id";
  var closing = message.type === "close-"+kind;
  if (!view || kind !== view.kind || message.requestId !== view.requestId || message.nodeId !== view.rootId) return;
  // 图片明细有独立的请求号，不能被后台的首页预检或其他列表回执覆盖。
  var type = copying ? layer+"-locator" : kind==="images" ? "image-view" : "slice-view";
  var reply = {type:type,nodeId:view.rootId,requestId:view.requestId,index:message.index};
  if (copying) reply.copyId = message.copyId;
  else if (kind === "images") reply.turn = message.turn;
  try {
    var selection = figma.currentPage.selection;
    if (selection.length !== 1 || !sameSliceView(view,selection[0])) {
      sliceView = null;
      reply.error = "selection";
    } else if (closing || message.type === "restore-"+kind) {
      restoreViewport(view);
    } else if (manualBusy || agentBusy) {
      reply.error = "busy";
    } else {
      var find = kind==="images" ? findPreviewImage : kind==="fonts" ? findPreviewFont : findPreviewSlice;
      var target = find(view,selection[0],message.index);
      if (!target) reply.error = "stale";
      else if (copying) {
        // 会话身份不能用于分享。绝不为复制而写入文件或退回原生节点号。
        var key = getFileKey(), locator = sourceId(key,"N",target.id);
        if (locator) reply.locator = locator;
        else reply.error = key === "figma-local-file" ? "identity" : "unavailable";
      } else focusViewport(view,target);
    }
  } catch (error) {
    reply.error = "unavailable";
  }
  if (closing) sliceView = null;
  else {
    reply.canRestore = !!(sliceView && view.origin);
    figma.ui.postMessage(reply);
  }
}
