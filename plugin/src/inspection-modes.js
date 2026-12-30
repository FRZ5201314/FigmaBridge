/** 只切换当前变量所在集合的取值下标。跨集合别名沿用该图层自己的模式，绝不写入 Figma。 */
function traceInspectionMode(snapshot,row,mode) {
  var variable = row.variable, visited = new Set();
  var result = {name:mode.name,current:row.binding.modeId === mode.modeId,path:[]};
  while (variable && !variable.unresolved) {
    if (visited.has(variable.id)) { result.error = "cycle"; break; }
    if (visited.size >= 32) { result.error = "depth"; break; }
    visited.add(variable.id);
    if (variable.resolvedType !== row.variable.resolvedType) { result.error = "type"; break; }
    var collection = snapshot.collections.get(variable.collectionId);
    if (!collection || collection.unresolved) { result.error = "collection"; break; }
    var id = variable.collectionId === row.variable.collectionId ? mode.modeId : row.modes[variable.collectionId];
    var choice = collection.modes.find(function (item) { return item.modeId === id; });
    if (!choice) { result.error = "mode"; break; }
    if (variable !== row.variable) result.path.push({name:variable.name,collection:collection.name,
      mode:choice.name,remote:variable.remote});
    var value = variable.valuesByMode[id];
    if (value == null) { result.error = "value"; break; }
    if (value.type !== "VARIABLE_ALIAS") {
      result.value = inspectionValue(value);
      break;
    }
    variable = snapshot.variables.get(value.id);
  }
  if (!variable || variable.unresolved) result.error = "alias";
  // 原生解析值可能包含继承覆盖。当前行只展示宿主给出的实际值，不能用推演结果补空。
  if (result.current) {
    result.value = inspectionValue(row.binding.value);
    if (row.binding.unresolved) result.error = result.error || "unresolved";
  }
  return result;
}

/** 只接受最新本地报告里的行号，不提供按任意变量 ID 查库的入口。 */
function inspectModes(message) {
  var snapshot = inspectionSnapshot, page = figma.currentPage, selection = page.selection;
  var reply = {type:"inspection-modes",request:message.request,nodeId:message.nodeId,row:message.row};
  if (!snapshot || snapshot.request !== message.request || snapshot.pageId !== page.id ||
      snapshot.nodeId !== message.nodeId || selection.length !== 1 || selection[0].id !== snapshot.nodeId ||
      !Number.isInteger(message.row) || message.row < 0 || message.row >= snapshot.rows.length) {
    reply.error = "stale";
  } else {
    var row = snapshot.rows[message.row];
    var collection = snapshot.collections.get(row.variable.collectionId);
    reply.modes = collection.modes.map(function (mode) { return traceInspectionMode(snapshot,row,mode); });
  }
  figma.ui.postMessage(reply);
}
