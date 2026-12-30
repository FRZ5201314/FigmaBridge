// 只读取本次查询或导出实际访问的节点，禁止枚举文档、团队库或样式的其他使用者。
var styleFields = {fill:"fillStyleId",stroke:"strokeStyleId",text:"textStyleId",effect:"effectStyleId",grid:"gridStyleId"};
var styleValues = {
  PAINT:["paints"], EFFECT:["effects"], GRID:["layoutGrids"],
  TEXT:["fontName","fontSize","letterSpacing","lineHeight","paragraphIndent","paragraphSpacing",
    "textCase","textDecoration","listSpacing","hangingPunctuation","hangingList"]
};

/** 绑定数组是 Figma 返回的别名列表，序号不能当作画笔或文本区间下标。 */
function collectBindings(source, styleId, result) {
  var fields = source.boundVariables || {};
  function add(field, alias) {
    if (alias && alias.type === "VARIABLE_ALIAS" && alias.id) {
      var binding = {field:field, id:alias.id};
      if (styleId) binding.styleId = styleId;
      result.push(binding);
    }
  }
  Object.keys(fields).sort().forEach(function (field) {
    var value = fields[field];
    if (Array.isArray(value)) value.forEach(function (alias) { add(field,alias); });
    else if (field === "componentProperties" && value) {
      Object.keys(value).sort().forEach(function (name) { add(field + "." + name,value[name]); });
    } else add(field,value);
  });
}

/** 仅捕获外部资源失效或权限不足。保留引用，不把失败当作空样式。 */
async function readResource(id, read, project) {
  try {
    var value = await read(id);
    if (value && value.id === id) {
      var data = {id:id,name:value.name,key:value.key,remote:value.remote};
      project(value,data);
      return data;
    }
  } catch (_) { /* 个别库资源不可读时仍可交付图像和其他引用。 */ }
  return {id:id,unresolved:true};
}

/** 按 ID 去重，按使用节点解析当前模式。相同变量在两个实例上可能有不同的值。 */
async function readDesignSystem(nodes,preview,cancelled,job) {
  var result = {collections:[], variables:[], styles:[], usages:[]};
  var styleIndex = new Map(), variableIndex = new Map(), collections = new Set();
  var ids = [], queued = new Set(), consumers = [], count = 0, runCount = 0, fields = Object.keys(styleFields);
  function enqueue(id) {
    if (queued.has(id)) return;
    if (queued.size >= 512) throw new Error("Too many variables. Select a smaller subtree (512 maximum).");
    queued.add(id);
    ids.push(id);
  }
  for (var i = 0; i < nodes.length; i++) {
    if (needsExportYield(job,i)) await yieldExport(job);
    if (cancelled && cancelled()) return null;
    var node = nodes[i], usage = {nodeId:node.id,styles:[],bindings:[]};
    collectBindings(node,null,usage.bindings);
    var usedStyles = new Set();
    for (var f = 0; f < fields.length; f++) {
      var field = fields[f];
      var styleId = node[styleFields[field]];
      if (styleId === figma.mixed && styleId !== undefined) {
        usage.styles.push({field:field,mixed:true});
        continue;
      }
      if (typeof styleId !== "string" || !styleId) continue;
      usage.styles.push({field:field,id:styleId});
      usedStyles.add(styleId);
    }
    readTextRuns(node,usage,preview,usedStyles,20000-runCount);
    if (usage.textRuns) runCount += usage.textRuns.length;
    // 不同区间、填充和描边可复用样式，按节点收集一次定义中的绑定。
    var styleIds = Array.from(usedStyles);
    for (var s = 0; s < styleIds.length; s++) {
      styleId = styleIds[s];
      if (!styleIndex.has(styleId)) {
        if (cancelled && cancelled()) return null;
        if (styleIndex.size >= 512) throw new Error("Too many styles. Select a smaller subtree (512 maximum).");
        var bindings = [];
        var style = await readResource(styleId, function (id) { return figma.getStyleByIdAsync(id); },
          function (source,data) {
            data.type = source.type;
            styleValues[source.type].forEach(function (key) {
              if (source[key] !== undefined) data[key] = source[key];
            });
            collectBindings(source,source.id,bindings);
          });
        styleIndex.set(styleId,style.unresolved ? [] : bindings);
        result.styles.push(style);
      }
      // 共享样式的定义只记一次，但需要在每个引用节点上解析变量。
      styleIndex.get(styleId).forEach(function (binding) { usage.bindings.push(Object.assign({},binding)); });
    }
    if (!usage.bindings.length && !usage.styles.length && !usage.textRuns && !usage.textRunsUnavailable) continue;
    count += usage.bindings.length;
    if (count > 20000) throw new Error("Too many variable bindings. Select a smaller subtree (20000 maximum).");
    usage.bindings.forEach(function (binding) { enqueue(binding.id); });
    result.usages.push(usage);
    consumers.push(node);
  }

  // 队列随各模式的别名增长，遇到环或重复依赖不会重复查询。
  for (var j = 0; j < ids.length; j++) {
    if (cancelled && cancelled()) return null;
    var variable = await readResource(ids[j], function (id) { return figma.variables.getVariableByIdAsync(id); },
      function (source,data) {
        data.collectionId = source.variableCollectionId;
        data.resolvedType = source.resolvedType;
        data.valuesByMode = source.valuesByMode;
        variableIndex.set(data.id,source);
      });
    result.variables.push(variable);
    if (variable.unresolved) continue;
    Object.keys(variable.valuesByMode).forEach(function (mode) {
      var value = variable.valuesByMode[mode];
      if (value && value.type === "VARIABLE_ALIAS") enqueue(value.id);
    });
    if (collections.has(variable.collectionId)) continue;
    if (cancelled && cancelled()) return null;
    collections.add(variable.collectionId);
    result.collections.push(await readResource(variable.collectionId,
      function (id) { return figma.variables.getVariableCollectionByIdAsync(id); },
      function (source,data) {
        data.defaultModeId = source.defaultModeId;
        data.modes = source.modes.map(function (mode) { return {modeId:mode.modeId,name:mode.name}; });
      }));
  }
  if (cancelled && cancelled()) return null;
  result.usages.forEach(function (usage,index) {
    if (!usage.bindings.length) return;
    var consumer = consumers[index], modes = consumer.resolvedVariableModes || {}, resolvedById = new Map();
    usage.bindings.forEach(function (binding) {
      if (resolvedById.has(binding.id)) {
        Object.assign(binding,resolvedById.get(binding.id));
        return;
      }
      var source = variableIndex.get(binding.id);
      if (source) {
        var modeId = modes[source.variableCollectionId];
        if (modeId) binding.modeId = modeId;
        try {
          var resolved = source.resolveForConsumer(consumer);
          if (resolved.value != null && resolved.value.type !== "VARIABLE_ALIAS") {
            binding.value = resolved.value;
            resolvedById.set(binding.id,{modeId:binding.modeId,value:binding.value});
            return;
          }
        } catch (_) { /* 不用默认模式替代当前消费者的值。 */ }
      }
      binding.unresolved = true;
      resolvedById.set(binding.id,{modeId:binding.modeId,unresolved:true});
    });
  });
  return result;
}
