// 字体族和样式常在末尾区分版本或字重。截短时保留两端，并避开代理对中间。
function fontLabel(name,limit) {
  if (name.length <= limit) return name;
  return sliceLabel(name,limit-12) + name.slice(-12).replace(/^[\uDC00-\uDFFF]/,"");
}

/** 详情仅显示当前页的图层名和最近三级父级，不读取正文或传递节点 ID。 */
function fontIssueRow(issue,root,targets) {
  var node = issue.node, row = {missing:issue.missing,mixed:issue.mixed,name:"",parents:[],isRoot:node === root};
  if (issue.font) {
    row.family = fontLabel(issue.font.family,64);
    row.style = fontLabel(issue.font.style,48);
  }
  var target = null;
  try {
    var lineage = nodeLineage(node,root,row.parents);
    row.name = sliceLabel(lineage[0][1] || node.type,80);
    row.moreParents = lineage.length > row.parents.length+2;
    target = {lineage:lineage,missing:issue.missing,mixed:issue.mixed,font:issue.font};
  } catch (_) {
    // 路径读取失败时保留已确认的字体状态和行号，但不允许定位。
    row.pathUnavailable = true;
  }
  targets.push(target);
  return row;
}

function textFontStatus(node) {
  var flag = null, mixed = false, font = null;
  try { flag = node.hasMissingFont; } catch (_) {}
  try {
    var value = node.fontName;
    mixed = value !== undefined && isMixedValue(value);
    if (!mixed && value) {
      var family = value.family, style = value.style;
      if (typeof family === "string" && family && typeof style === "string" && style)
        font = {family:family,style:style};
    }
  } catch (_) {}
  // 明确缺失优先于字体名读取失败，无法确认时不能误报正常。
  return {node:node,mixed:mixed,font:font,missing:flag===true,healthy:flag===false && !!(mixed || font)};
}

/** 筛选只接受同一选区上一次展示的分组。完整字体身份和计数分开保存，刷新不会沿用旧排名。 */
function fontReportQuery(message,view) {
  var query = {page:message.fontPage,groups:message.fontGroups===true,requestId:message.requestId,choices:[]};
  if (message.fontFilter != null) {
    var choices = view && view.fontChoices || [];
    query.filter = choices.find(function (choice) { return choice.token === message.fontFilter; });
    if (query.groups || !query.filter) throw new Error(currentLanguage === "zh" ?
      "字体筛选已失效，请重新选择分组。" : "This filter expired. Choose a font group again.");
    query.choices.push(query.filter);
  }
  return query;
}

// 完整字体族和样式共同标识一项。分隔符和截短的显示名都可能重名。
function fontFaceKey(font) {
  return JSON.stringify([font.family,font.style]);
}

function fontIssueKey(issue) {
  if (!issue.missing) return "unknown";
  if (issue.mixed) return "mixed";
  if (!issue.font) return "unnamed";
  return fontFaceKey(issue.font);
}

function fontGroupDetails(choice,count) {
  var row = {kind:choice.font ? "face" : choice.key,count:count,token:choice.token};
  if (choice.font) {
    row.family = fontLabel(choice.font.family,64);
    row.style = fontLabel(choice.font.style,48);
  }
  return row;
}

/** 先列明确缺失的单一字体，同数量按原稿顺序。无法归到具体字体的图层单列在末尾。 */
function orderedFontGroups(groups) {
  var sorted = Array.from(groups.values());
  sorted.sort(function (a,b) {
    return Number(!!b.font)-Number(!!a.font) || b.count-a.count || a.order-b.order;
  });
  return sorted;
}

function missingFaceCount(groups) {
  return groups.size - Number(groups.has("mixed")) - Number(groups.has("unnamed")) - Number(groups.has("unknown"));
}

function fillFontGroups(result,query,groups) {
  var sorted = orderedFontGroups(groups);
  result.groupCount = sorted.length;
  result.faceCount = missingFaceCount(groups);
  var end = reportPage(result,query.page,sorted.length);
  result.groups = [];
  for (var i=result.start; i<end; i++) {
    var group = sorted[i], choice = {key:group.key,font:group.font,token:query.requestId+"/"+i};
    query.choices.push(choice);
    result.groups.push(fontGroupDetails(choice,group.count));
  }
}

/** 面板与智能体共用图层级分类。混排可同时缺字体，不加载字体或猜测缺失区间。 */
function scanTextFonts(nodes,groups,onIssue) {
  var result = {total:nodes.length,missing:0,unknown:0,mixed:0};
  // 规模预检用栈倒序访问子层，文字均为叶节点，反向读取可恢复原稿顺序。
  for (var i=nodes.length-1; i>=0; i--) {
    var issue = textFontStatus(nodes[i]);
    if (issue.mixed) result.mixed++;
    if (issue.healthy) continue;
    if (issue.missing) result.missing++;
    else result.unknown++;
    if (groups) {
      var key = fontIssueKey(issue), group = groups.get(key);
      if (group) group.count++;
      else groups.set(key,{key:key,font:issue.missing ? issue.font : null,count:1,order:groups.size});
    } else if (onIssue) onIssue(issue);
  }
  return result;
}

/** 智能体只收可确认的字体组合。特殊情况始终单计，不占分组额度，也不返回面板定位信息。 */
function agentFontSummary(nodes,limit) {
  var groups = new Map(), result = scanTextFonts(nodes,groups);
  result.mixedMissing = groups.has("mixed") ? groups.get("mixed").count : 0;
  result.unnamedMissing = groups.has("unnamed") ? groups.get("unnamed").count : 0;
  result.faceCount = missingFaceCount(groups);
  result.groupsTruncated = result.faceCount > limit;
  result.groups = [];
  if (!limit || !result.faceCount) return result;
  var sorted = orderedFontGroups(groups);
  for (var i=0; i<Math.min(limit,result.faceCount); i++) {
    var group = sorted[i], font = group.font;
    var family = fontLabel(font.family,64), style = fontLabel(font.style,48);
    result.groups.push({family:family,style:style,count:group.count,
      labelTruncated:family!==font.family || style!==font.style});
  }
  return result;
}

/** 仅本地明细保留可定位的文字图层，智能体预检不会更新或读取面板状态。 */
function previewTextFonts(root,nodes,query,targets) {
  var groups = query && query.groups ? new Map() : null;
  var missing = [], unknown = [];
  var result = scanTextFonts(nodes,groups,query && !groups ? function (issue) {
    if (!query.filter || fontIssueKey(issue) === query.filter.key)
      (issue.missing ? missing : unknown).push(issue);
  } : null);
  if (groups) fillFontGroups(result,query,groups);
  else if (query) {
    var count = missing.length+unknown.length, end = reportPage(result,query.page,count);
    if (query.filter) result.filter = fontGroupDetails(query.filter,count);
    result.rows = [];
    for (var j=result.start; j<end; j++) {
      var row = j < missing.length ? missing[j] : unknown[j-missing.length];
      result.rows.push(fontIssueRow(row,root,targets));
    }
  }
  return result;
}

/** 复核文字层级和字体状态，避免在修复后沿用旧列表定位。 */
function findPreviewFont(view,root,index) {
  var node = findPreviewLayer(view,root,index);
  if (!node || node.type !== "TEXT") return null;
  var target = view.targets[index];
  var current = textFontStatus(node);
  if (current.healthy || current.missing !== target.missing || current.mixed !== target.mixed ||
      !!current.font !== !!target.font || (current.font &&
      (current.font.family !== target.font.family || current.font.style !== target.font.style))) return null;
  return node;
}

function checkedFontKey(font) {
  if (!font || typeof font.family !== "string" || !font.family ||
      typeof font.style !== "string" || !font.style) throw new Error("Invalid font name");
  return fontFaceKey(font);
}

/** 可用列表只在本次核对期间留在沙箱，读取失败不能把所有字体标成未列出。 */
async function availableFontKeys() {
  try {
    var fonts = await figma.listAvailableFontsAsync(), keys = new Set();
    if (!Array.isArray(fonts)) return null;
    for (var i=0; i<fonts.length; i++) keys.add(checkedFontKey(fonts[i].fontName));
    return keys;
  } catch (_) { return null; }
}

/** 读取完整文字范围，仅返回本页去重后的名称和列表匹配状态，不发送正文或区间。 */
function mixedFontPage(node,page,available) {
  var length = node.characters.length;
  if (!length) return null;
  var names = node.getRangeAllFontNames(0,length);
  if (!Array.isArray(names) || !names.length) return null;
  var used = new Map();
  for (var i=0; i<names.length; i++) used.set(checkedFontKey(names[i]),names[i]);
  var result = {count:used.size,faces:[]};
  var end = reportPage(result,page,used.size,5), index = 0;
  used.forEach(function (font,key) {
    var pos = index++;
    if (pos < result.start || pos >= end) return;
    var family = fontLabel(font.family,64), style = fontLabel(font.style,48);
    result.faces.push({family:family,style:style,labelTruncated:family!==font.family || style!==font.style,
      listed:available ? available.has(key) : null});
  });
  return result;
}

function currentMixedLayer(view,index) {
  var selection = figma.currentPage.selection;
  if (selection.length !== 1 || !sameSliceView(view,selection[0]) ||
      !view.targets[index] || !view.targets[index].mixed) return null;
  return findPreviewFont(view,selection[0],index);
}

/** 仅本地明细可按行请求。等待可用列表期间可能切换分组、移走图层或修复字体。 */
async function inspectMixedFonts(message) {
  var view = sliceView, index = message.index;
  if (!view || view.kind !== "fonts" || view.requestId !== message.requestId || view.rootId !== message.nodeId ||
      !Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(message.detailId) ||
      !Number.isSafeInteger(message.page) || message.page < 0) return;
  var reply = {type:"mixed-fonts",requestId:view.requestId,nodeId:view.rootId,index:index,detailId:message.detailId};
  try {
    if (manualBusy || agentBusy) reply.error = "busy";
    else if (!currentMixedLayer(view,index)) reply.error = "stale";
    else {
      view.detailId = message.detailId;
      var available = await availableFontKeys();
      if (sliceView !== view || view.requestId !== message.requestId || view.detailId !== message.detailId) return;
      var node = currentMixedLayer(view,index);
      if (manualBusy || agentBusy) reply.error = "busy";
      else if (!node) reply.error = "stale";
      else {
        reply.usage = mixedFontPage(node,message.page,available);
        if (!reply.usage) reply.error = "unavailable";
      }
    }
  } catch (_) {
    // 原生异常可能含有设计内容，不直接转发。
    reply.error = "unavailable";
  }
  figma.ui.postMessage(reply);
}
