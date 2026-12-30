/** 同一次请求内，切图、原始树和属性定义复用相同的主组件查询结果。 */
async function mainComponent(node, cache) {
  if (node.type === "COMPONENT") return node;
  if (node.type !== "INSTANCE") return null;
  if (cache && cache.has(node.id)) return cache.get(node.id);
  var main = null;
  try {
    main = node.getMainComponentAsync ? await node.getMainComponentAsync() : node.mainComponent;
  } catch (_) { /* 库离线时仍可读取实例自己的属性。 */ }
  if (cache) cache.set(node.id,main);
  return main;
}

// 完整属性名含唯一后缀，显示名相同的两个文本属性不能合并。
function componentFields(fields, isDefinition, preview) {
  var key = isDefinition ? "defaultValue" : "value";
  return Object.keys(fields).sort().map(function (name) {
    var field = fields[name], value = field[key], item = {name:name,type:field.type};
    if (preview && field.type === "TEXT" && typeof value === "string" && value.length > 250) {
      value = value.slice(0,250);
      item.truncated = true;
    }
    item[key] = value;
    if (isDefinition && Array.isArray(field.variantOptions)) item.variantOptions = field.variantOptions;
    if (Array.isArray(field.preferredValues)) {
      item.preferredValues = field.preferredValues.map(function (entry) { return {type:entry.type,key:entry.key}; });
    }
    var alias = field.boundVariables && field.boundVariables[key];
    if (alias && alias.type === "VARIABLE_ALIAS") item.variableId = alias.id;
    return item;
  });
}

/** 变体属性定义归组件集所有。只读取被引用的定义，不访问同组其他变体的子树。 */
function componentDefinition(owner,preview) {
  var item = {id:owner.id,name:owner.name,type:owner.type,key:owner.key,remote:owner.remote};
  try {
    item.properties = componentFields(owner.componentPropertyDefinitions,true,preview);
  } catch (_) { item.unresolved = true; }
  return item;
}

/** 仅保留本次结果内的显式覆盖。隐藏或截断的目标只计数，不尝试加载。 */
async function readComponents(nodes,cache,preview,job) {
  var result = {definitions:[],usages:[],references:[]};
  var ids = new Set(nodes.map(function (node) { return node.id; })), seen = new Set();
  for (var i = 0; i < nodes.length; i++) {
    if (needsExportYield(job,i)) await yieldExport(job);
    checkExport(job);
    var node = nodes[i], refs = node.componentPropertyReferences;
    if (refs) {
      ["visible","characters","mainComponent"].forEach(function (field) {
        if (typeof refs[field] === "string") result.references.push({nodeId:node.id,field:field,name:refs[field]});
      });
    }
    if (node.type !== "COMPONENT_SET" && node.type !== "COMPONENT" && node.type !== "INSTANCE") continue;
    var usage = {nodeId:node.id};
    try {
      var main = node.type === "COMPONENT_SET" ? node : await mainComponent(node,cache);
      if (!main) usage.unresolved = true;
      else {
        var owner = main.parent && main.parent.type === "COMPONENT_SET" ? main.parent : main;
        if (!seen.has(owner.id)) {
          result.definitions.push(componentDefinition(owner,preview));
          seen.add(owner.id);
        }
        usage.definitionId = owner.id;
        if (node.type !== "COMPONENT_SET") usage.componentId = main.id;
      }
    } catch (_) { usage.unresolved = true; }
    if (node.type === "INSTANCE") {
      try { usage.properties = componentFields(node.componentProperties,false,preview); }
      catch (_) { usage.propertiesUnavailable = true; }
      try {
        var overrides = node.overrides;
        usage.overrides = overrides.filter(function (entry) { return ids.has(entry.id); })
          .map(function (entry) { return {nodeId:entry.id,fields:entry.overriddenFields}; });
        usage.omittedOverrides = overrides.length - usage.overrides.length;
      } catch (_) { usage.overridesUnavailable = true; }
      try {
        usage.exposedIds = node.exposedInstances.map(function (child) { return child.id; })
          .filter(function (id) { return ids.has(id); });
      } catch (_) { usage.exposedUnavailable = true; }
    }
    result.usages.push(usage);
  }
  return result;
}
