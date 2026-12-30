// 沙箱和面板共用固定清单。只允许拆开这些数组，消息不能指定任意对象路径。
var exportRowFields = [
  "nodes","design.layers","design.effectDiagnostics","design.excludedNodeIds",
  "designSystem.collections","designSystem.variables","designSystem.styles","designSystem.usages",
  "components.definitions","components.usages","components.references","prototype.reactions","assets"
];
var exportRowBatch = 512;

/** 按原有字段位置替换数组，保留可选字段缺省和序列化顺序。 */
function exportRowField(pkg,name) {
  var path = name.split(".");
  return {owner:path.length===1 ? pkg : pkg[path[0]],key:path[path.length-1]};
}
