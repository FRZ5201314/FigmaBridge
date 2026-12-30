// 检查报告只在当前插件内显示。失去选区或关闭面板时丢弃仍在等待资源的请求。
var inspectionEpoch = 0, inspectionSnapshot = null;

function resetInspection() {
  inspectionSnapshot = null;
  return ++inspectionEpoch;
}

/** 按图层展示实际使用的主题值，不把其他模式的内容、变量表或链接发给界面。 */
function selectionReport(nodes,system,truncated,snapshot) {
  var report = {count:nodes.length,truncated:truncated,variables:[],styles:[],runs:[],issues:[]};
  function byId(list) {
    return new Map(list.map(function (item) { return [item.id,item]; }));
  }
  var lookup = byId(nodes), variables = byId(system.variables), styles = byId(system.styles);
  var collections = byId(system.collections), modes = new Map(), referenced = new Set();
  if (snapshot) {
    snapshot.variables = variables;
    snapshot.collections = collections;
    snapshot.rows = [];
  }
  function issue(name,kind,detail) {
    report.issues.push({name:name,kind:kind,detail:detail});
  }
  system.collections.forEach(function (collection) {
    if (collection.unresolved) return issue(collection.id,"collection");
    var names = new Map();
    collection.modes.forEach(function (mode) { names.set(mode.modeId,mode.name); });
    modes.set(collection.id,names);
  });
  system.usages.forEach(function (usage) {
    var node = lookup.get(usage.nodeId), seen = new Set(), applied = new Set();
    usage.styles.forEach(function (ref) {
      if (ref.id) applied.add(ref.id);
      else if (!usage.textRuns || (ref.field !== "fill" && ref.field !== "text"))
        issue(node.name,"mixed",ref.field);
    });
    if (usage.textRunsUnavailable) issue(node.name,"unavailable");
    if (usage.textRunsTruncated) issue(node.name,"shortened");
    // characters 是宿主属性，同一层只读取一次。
    var text = usage.textRuns ? previewCharacters(node.characters) : "";
    (usage.textRuns || []).forEach(function (run) {
      if (run.textStyleId) applied.add(run.textStyleId);
      if (run.fillStyleId) applied.add(run.fillStyleId);
      var style = styles.get(run.textStyleId);
      report.runs.push({name:node.name,text:text.slice(run.start,run.end),
        start:run.start,end:run.end,font:run.fontName,size:run.fontSize,decoration:run.textDecoration,
        color:inspectionColor(run.fills),hasLink:run.hasLink,style:style && style.name});
    });
    applied.forEach(function (id) {
      var style = styles.get(id);
      if (!style || style.unresolved) return issue(node.name,"style",id);
      report.styles.push({name:style.name,layer:node.name,kind:style.type,remote:style.remote,
        font:style.fontName,size:style.fontSize,color:inspectionColor(style.paints)});
    });
    // 同一变量可能同时在节点、区间和画笔出现，每个图层只列一次。
    var consumerModes;
    usage.bindings.forEach(function (binding) {
      if (seen.has(binding.id)) return;
      seen.add(binding.id);
      referenced.add(binding.id);
      var variable = variables.get(binding.id);
      if (!variable || variable.unresolved)
        return issue(node.name,"variable",variable && variable.name || binding.id);
      if (binding.unresolved) issue(node.name,"variable",variable.name);
      var collection = collections.get(variable.collectionId);
      var names = modes.get(variable.collectionId);
      var raw = variable.valuesByMode[binding.modeId];
      var alias = raw && raw.type === "VARIABLE_ALIAS" && variables.get(raw.id);
      var row;
      if (snapshot && names && names.size) {
        if (!consumerModes) consumerModes = node.resolvedVariableModes || {};
        row = snapshot.rows.length;
        snapshot.rows.push({variable:variable,binding:binding,modes:consumerModes});
      }
      report.variables.push({name:variable.name,layer:node.name,kind:variable.resolvedType,remote:variable.remote,
        collection:collection && collection.name,compareRow:row,unresolved:binding.unresolved,
        mode:names && names.get(binding.modeId),alias:alias ? alias.name || alias.id : undefined,
        value:inspectionValue(binding.value)});
    });
  });
  system.variables.forEach(function (variable) {
    if (variable.unresolved && !referenced.has(variable.id)) issue(variable.id,"alias");
  });
  return report;
}

function inspectionValue(value) {
  return typeof value === "string" && value.length > 250 ? previewCharacters(value) + "…" : value;
}

function inspectionColor(paints) {
  if (!paints || paints.length !== 1 || paints[0].type !== "SOLID" || paints[0].visible === false) return;
  var paint = paints[0];
  return Object.assign({},paint.color,{a:paint.opacity});
}

var inspectionBatchSize = 500;

/** 只从当前选区按画层顺序读取。复核已经过的节点和父级，只对本批收集样式。 */
function inspectionBatch(root,offset,prior) {
  var stack = [{children:[root],index:0,parent:""}], order = [], nodes = [];
  var end = offset + inspectionBatchSize;
  // 多读一个可见节点决定能否继续。向前翻时也要验证刚离开的那一批。
  var limit = Math.max(end + 1,prior ? prior.order.length : 0);
  while (stack.length && order.length < limit) {
    var frame = stack[stack.length-1];
    if (frame.index >= frame.children.length) { stack.pop(); continue; }
    var node = frame.children[frame.index++];
    if (node !== root && node.visible === false) continue;
    var index = order.length, before = prior && prior.order[index], id = node.id;
    if (before && (before.id !== id || before.parent !== frame.parent)) return null;
    order.push(before || {id:id,parent:frame.parent});
    if (index >= offset && index < end) nodes.push(node);
    if (order.length < limit) {
      var children = getChildren(node);
      if (children.length) stack.push({children:children,index:0,parent:id});
    }
  }
  if (!nodes.length || (prior && order.length < prior.order.length)) return null;
  return {nodes:nodes,order:order,more:order.length > end};
}

/** 翻批只接受前后一步，不能由面板传入任意起点或越过选区。 */
async function inspectSelection(message) {
  var previous = inspectionSnapshot, epoch = resetInspection(), page = figma.currentPage;
  function current() {
    var selection = figma.currentPage.selection;
    return figma.currentPage.id === page.id && selection.length === 1 && selection[0].id === message.nodeId;
  }
  function reply(result) {
    if (epoch !== inspectionEpoch) return;
    figma.ui.postMessage(Object.assign({type:"inspection",request:message.request,nodeId:message.nodeId},
      current() ? result : {error:"selection"}));
  }
  if (!current()) return reply({error:"selection"});
  if (agentBusy || manualBusy) return reply({error:"busy"});
  try {
    var offset = 0, prior = null;
    if (message.direction !== undefined) {
      if (!previous || previous.request !== message.previousRequest || previous.nodeId !== message.nodeId ||
          previous.pageId !== page.id || (message.direction !== 1 && message.direction !== -1) ||
          (message.direction === 1 ? !previous.more : !previous.offset)) return reply({error:"changed"});
      offset = previous.offset + message.direction * inspectionBatchSize;
      prior = previous;
    }
    var root = page.selection[0], part = inspectionBatch(root,offset,prior);
    if (!part) return reply({error:"changed"});
    var system = await readDesignSystem(part.nodes,true,function () { return epoch !== inspectionEpoch; });
    if (!system || epoch !== inspectionEpoch) return;
    if (!current()) return reply({error:"selection"});
    // 等待样式库时也可能插入或删除图层。结束位置改变同样要让用户重新检查。
    var checked = inspectionBatch(root,offset,part);
    if (!checked || checked.order.length !== part.order.length) return reply({error:"changed"});
    var snapshot = {request:message.request,nodeId:message.nodeId,pageId:page.id,
      order:part.order,offset:offset,more:part.more};
    var report = selectionReport(part.nodes,system,part.more,snapshot);
    report.offset = offset;
    inspectionSnapshot = snapshot;
    reply({report:report});
  } catch (error) {
    reply({error:/maximum/.test(String(error)) ? "limit" : "unavailable"});
  }
}
