/** 只检查当前文件能否解析图片引用。缓存本次查询的状态，不持有图片或读取字节。 */
function imageReferenceIssue(hash,cache) {
  if (hash === null) return "unassigned";
  if (typeof hash !== "string" || !hash.trim()) return "unreadable";
  if (!cache.has(hash)) {
    var status = "unreadable";
    try {
      var image = figma.getImageByHash(hash);
      if (image === null) status = "unresolved";
      else if (image) status = null;
    } catch (_) {}
    cache.set(hash,status);
  }
  return cache.get(hash);
}

/** 图层内按填充、描边分别累计。单项失败不影响后续项，未知画笔不计入已确认的图片数。 */
function inspectImagePaints(node,field,report,cache,evidence) {
  var issues = null, segment = -1;
  function record(reason,index,hash,paintCount) {
    // 右侧面板从上到下与 API 数组反向。保留原下标和总数，任一端增删画笔都要复核。
    if (evidence) evidence.push([field,segment,index,reason,typeof hash==="string" ? hash : null,paintCount]);
    if (!reason) return;
    if (!issues) issues = {};
    issues[reason] = (issues[reason] || 0)+1;
    report[reason]++;
  }
  function scan(paints) {
    if (!Array.isArray(paints)) return record("unreadable");
    for (var i=0; i<paints.length; i++) {
      try {
        var paint = paints[i];
        if (paint.visible === false || paint.type !== "IMAGE") continue;
        report[field]++;
        var hash = paint.imageHash;
        record(imageReferenceIssue(hash,cache),i,hash,paints.length);
      } catch (_) { record("unreadable",i,null,paints.length); }
    }
  }
  try {
    var paints = node[field];
    if (paints === undefined) return null;
    if (field === "fills" && node.type === "TEXT" && isMixedValue(paints)) {
      // 混排只请求填充属性。相邻区间按 Figma 返回的样式段统计，不传出区间或文字。
      var segments = node.getStyledTextSegments(["fills"]);
      if (!Array.isArray(segments) || !segments.length) record("unreadable");
      else for (var i=0; i<segments.length; i++) {
        segment = i;
        try { scan(segments[i].fills); } catch (_) { record("unreadable"); }
      }
    } else scan(paints);
  } catch (_) { record("unreadable"); }
  return issues;
}

function imageIssueRow(issue,root,targets) {
  var node = issue.node;
  var row = {name:"",isRoot:node===root,parents:[],fills:issue.fills,strokes:issue.strokes};
  var target = null;
  try {
    var lineage = nodeLineage(node,root,row.parents);
    row.name = sliceLabel(lineage[0][1] || node.type,80);
    row.moreParents = lineage.length > row.parents.length+2;
    target = {lineage:lineage,evidence:JSON.stringify(issue.evidence)};
  } catch (_) {
    row.parents = [];
    row.pathUnavailable = true;
  }
  targets.push(target);
  return row;
}

// 智能体可以检查非当前页。仅面板定位需要保留父级 ID，两端都跳过隐藏祖先。
function visibleImageScope(root,page,path) {
  var ancestor = root;
  while (ancestor && ancestor.type !== "PAGE") {
    if (ancestor.removed || ancestor.visible === false) return false;
    if (path) path.push(ancestor.id);
    ancestor = ancestor.parent;
  }
  return ancestor === page;
}

function imageRootPath(root) {
  var path = [];
  return visibleImageScope(root,figma.currentPage,path) ? JSON.stringify(path) : null;
}

function imageCounts() {
  return {fills:0,strokes:0,unassigned:0,unresolved:0,unreadable:0};
}

function layerImageIssues(node,report,cache,retain) {
  var evidence = retain ? [] : null;
  var fills = inspectImagePaints(node,"fills",report,cache,evidence);
  var strokes = inspectImagePaints(node,"strokes",report,cache,evidence);
  return fills || strokes ? {node:node,fills:fills,strokes:strokes,evidence:evidence} : null;
}

/** 定位、复制和展开明细都只重查点击的图层，避免同名重排、换图或修复后沿用旧结果。 */
function verifiedImageIssue(view,root,index) {
  var node = findPreviewLayer(view,root,index);
  if (!node || !view.scope || view.scope !== imageRootPath(root)) return null;
  var issue = layerImageIssues(node,imageCounts(),new Map(),true);
  return issue && JSON.stringify(issue.evidence) === view.targets[index].evidence ? issue : null;
}

function findPreviewImage(view,root,index) {
  var issue = verifiedImageIssue(view,root,index);
  return issue && issue.node;
}

/** 保持填充、描边与文字段的顺序，只在每一组内按右侧面板从上往下显示。 */
function imagePositionPage(evidence,page) {
  var result = {count:0,rows:[]};
  for (var i=0; i<evidence.length; i++) {
    if (evidence[i][3]) result.count++;
  }
  var end = reportPage(result,page,result.count,5), seen = 0;
  var start = 0;
  while (start<evidence.length && seen<end) {
    var field = evidence[start][0], segment = evidence[start][1], next = start+1;
    while (next<evidence.length && evidence[next][0]===field && evidence[next][1]===segment) next++;
    for (var j=next-1; j>=start && seen<end; j--) {
      var entry = evidence[j], index = entry[2], reason = entry[3], paintCount = entry[5];
      if (!reason || seen++ < result.start) continue;
      // 整组不可读时不猜测序号，原始引用不离开沙箱。
      result.rows.push({field:field,segment:segment<0 ? null : segment+1,
        paint:index==null ? null : paintCount-index,reason:reason});
    }
    start = next;
  }
  return result;
}

/** 只允许在当前本地图片列表按行展开。每次翻页都重新核对原选区和问题位置。 */
function inspectImagePositions(message) {
  var view = sliceView, index = message.index;
  if (!view || view.kind !== "images" || view.requestId !== message.requestId || view.rootId !== message.nodeId ||
      !Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(message.detailId) || message.detailId < 1 ||
      !Number.isSafeInteger(message.page) || message.page < 0) return;
  var reply = {type:"image-positions",requestId:view.requestId,nodeId:view.rootId,index:index,detailId:message.detailId};
  try {
    if (manualBusy || agentBusy) reply.error = "busy";
    else {
      var selection = figma.currentPage.selection;
      var issue = selection.length === 1 && sameSliceView(view,selection[0]) &&
        verifiedImageIssue(view,selection[0],index);
      if (!issue) reply.error = "stale";
      else reply.positions = imagePositionPage(issue.evidence,message.page);
    }
  } catch (_) { reply.error = "unavailable"; }
  figma.ui.postMessage(reply);
}

/** 两端共用分类与查询缓存。仅本地列表保留问题行和定位信息。 */
function scanImageReferences(nodes,list) {
  var cache = new Map(), report = imageCounts();
  report.nodes = nodes.length;
  report.affected = 0;
  for (var i=0; i<nodes.length; i++) {
    var retain = list && Math.floor(list.matched/list.size) <= list.page;
    var issue = layerImageIssues(nodes[i],report,cache,retain);
    if (!issue) continue;
    report.affected++;
    if (!list) continue;
    if (list.filter && !(issue.fills && issue.fills[list.filter]) && !(issue.strokes && issue.strokes[list.filter])) continue;
    // 只保留当前匹配页，刷新后页数缩减时可直接采用最后一页。
    if (retain) {
      if (list.issues.length === list.size) list.issues = [];
      list.issues.push(issue);
    }
    list.matched++;
  }
  report.unique = cache.size;
  return report;
}

/** 全选区按问题项统计，匹配后按图层分页。同一层的填充和描边不会占两行。 */
function previewImageReferences(root,page,view,filter) {
  var nodes = [], list = {page:page,filter:filter,size:20,matched:0,issues:[]};
  view.scope = imageRootPath(root);
  if (view.scope) checkExportSize(root,null,nodes);
  var report = scanImageReferences(nodes,list);
  if (filter) report.filter = filter;
  report.matched = list.matched;
  reportPage(report,page,report.matched,list.size);
  var targets = [];
  report.rows = list.issues.map(function (entry) { return imageIssueRow(entry,root,targets); });
  view.targets = targets;
  return report;
}

/** 仅本地面板显式请求时检查当前单选，独立于切图估算、设计包和智能体授权。 */
function inspectImages(message) {
  var reply = {type:"image-report",requestId:message.requestId,nodeId:message.nodeId};
  if (!Number.isSafeInteger(message.page) || message.page < 0 || !message.nodeId) return;
  var previous = sliceView;
  sliceView = null;
  try {
    var selection = figma.currentPage.selection, root = selection[0];
    if (selection.length !== 1 || root.id !== message.nodeId || root.removed || owningPage(root)!==figma.currentPage)
      reply.error = "selection";
    else {
      // 即使刷新失败也要能还原首次定位前的视图，旧行则立即失效。
      var same = previous && previous.kind==="images" && sameSliceView(previous,root);
      sliceView = {kind:"images",rootId:root.id,documentId:documentIdentity(),pageId:figma.currentPage.id,
        requestId:message.requestId,targets:[],origin:same ? previous.origin : null};
      var filter = message.filter;
      if (manualBusy || agentBusy) reply.error = "busy";
      else if (filter !== undefined && filter !== "unassigned" && filter !== "unresolved" && filter !== "unreadable")
        reply.error = "filter";
      else reply.images = previewImageReferences(root,message.page,sliceView,filter);
    }
  } catch (error) {
    // 原生异常可能带有私有资源信息，面板只接收固定错误码。
    reply.error = error && error.code==="node-limit" ? "limit" : "unavailable";
  }
  reply.canRestore = !!(sliceView && sliceView.origin);
  figma.ui.postMessage(reply);
}
