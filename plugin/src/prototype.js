/** 仅提取交互关系。外部链接、赋值内容和条件表达式不进入包，也不跟随目标读取其他页面。 */
function readPrototype(nodes) {
  var ids = new Set(nodes.map(function (node) { return node.id; }));
  var reactions = [], count = 0;
  function copy(source,keys) {
    var out = {};
    keys.forEach(function (key) { if (source[key] !== undefined) out[key] = source[key]; });
    return out;
  }
  function actions(list,depth) {
    if (depth > 8) throw new Error("Prototype nesting exceeds 8 levels.");
    count += list.length;
    if (count > 20000) throw new Error("Too many prototype actions. Select a smaller subtree.");
    return list.map(function (action) {
      var item = {type:action.type};
      if (action.type === "NODE" || action.type === "UPDATE_MEDIA_RUNTIME") {
        item.destinationId = action.destinationId || null;
        item.targetScope = item.destinationId ? (ids.has(item.destinationId) ? "inside" : "outside") :
          (action.type === "NODE" ? "missing" : "self");
        if (action.type === "NODE") {
          item.navigation = action.navigation;
          item.transition = action.transition ? copy(action.transition,
            ["type","duration","direction","matchLayers","easing"]) : null;
          Object.assign(item,copy(action,["overlayRelativePosition","preserveScrollPosition",
            "resetVideoPosition","resetScrollPosition","resetInteractiveComponents"]));
        } else Object.assign(item,copy(action,["mediaAction","amountToSkip","newTimestamp"]));
      } else if (action.type === "CONDITIONAL") {
        // 有条件的分支和默认分支保持原顺序，不将其当作连续执行的跳转。
        item.branches = action.conditionalBlocks.map(function (block) {
          return {hasCondition:block.condition != null,actions:actions(block.actions,depth+1)};
        });
      } else if (action.type === "SET_VARIABLE") item.variableId = action.variableId;
      else if (action.type === "SET_VARIABLE_MODE")
        Object.assign(item,copy(action,["variableCollectionId","variableModeId"]));
      else if (action.type !== "BACK" && action.type !== "CLOSE") item.typeOnly = true;
      return item;
    });
  }
  nodes.forEach(function (node) {
    var source = node.reactions;
    if (!Array.isArray(source)) return;
    source.forEach(function (reaction) {
      // 新旧字段可能并存，优先采用多动作数组，避免重复记录首项。
      var list = Array.isArray(reaction.actions) ? reaction.actions : reaction.action ? [reaction.action] : [];
      var trigger = reaction.trigger && copy(reaction.trigger,["type","timeout","delay","device","keyCodes","mediaHitTime"]);
      reactions.push({nodeId:node.id,trigger:trigger || null,actions:actions(list,0)});
    });
  });
  return {reactions:reactions};
}
