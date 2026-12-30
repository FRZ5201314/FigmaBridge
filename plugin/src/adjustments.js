// 每份计划只对应一个选区和一种修改。凭据、资源对象、快照和批准标记只驻留在沙箱。
var pendingAdjustment=null, adjustmentEpoch=0;

function clearAdjustment() {
  if (!pendingAdjustment) return;
  var planId=pendingAdjustment.plan.planId;
  pendingAdjustment=null;
  figma.ui.postMessage({type:"adjust-review",planId:planId,plan:null});
}

function ensureNoAdjustment() {
  if (pendingAdjustment && pendingAdjustment.plan.expiresAt<=Date.now()) clearAdjustment();
  if (pendingAdjustment) throw new Error("Finish or dismiss the current adjustment first.");
}

function requireAdjustmentSlot() {
  ensureNoAdjustment();
  if (pendingCreation && pendingCreation.plan.expiresAt<=Date.now()) clearCreation();
  if (pendingBatch && pendingBatch.plan.expiresAt<=Date.now()) clearBatch();
  if (pendingCreation || pendingBatch || editScope)
    throw new Error("Dismiss other reviews and turn off single-layer editing first.");
}

function adjustmentTarget(input,kind,addedId) {
  resourceScope(input);
  var node=selectedTarget(), path=[], modes=[];
  if (input.nodeId!==node.id || !(node.width>0 && node.height>0)) throw new Error("Selection changed.");
  for (var n=node;n && n.type!=="PAGE";n=n.parent) {
    if (n.visible===false || n.removed) throw new Error("The selected layer must be visible.");
    path.push([n.id,n.name,n.x,n.y,n.width,n.height,n.rotation,n.explicitVariableModes]);
    modes.push(Object.assign({},n.resolvedVariableModes));
  }
  var children=getChildren(node).filter(function (c) {return c.id!==addedId;});
  var layout={};
  readLayout(node,layout,node.parent.layoutMode);
  // 异步写入样式或实例后，除本次修改外的上下文仍须匹配。
  var bindings=Object.assign({},node.boundVariables);
  if (kind==="paintStyle") delete bindings.fills;
  var snapshot=JSON.stringify([path,node.type,layout,node.opacity,node.cornerRadius,node.strokes,
    node.strokeStyleId,node.effectStyleId,node.effects,bindings,node.clipsContent,
    kind==="paintStyle" ? null : [node.fills,node.fillStyleId],
    children.map(function (c) {return [c.id,c.name,c.type,c.visible,c.locked,c.x,c.y,c.width,c.height,
      c.rotation,c.layoutAlign,c.layoutGrow,c.layoutPositioning,c.boundVariables];})]);
  return {node:node,snapshot:snapshot,childCount:children.length,modes:modes};
}

// 首次绑定样式或插入实例可能让宿主补充新的继承模式。原有模式必须保留，显式模式由快照逐项复核。
function matchingModes(before,after,applied) {
  return before.length===after.length && before.every(function (row,i) {
    var keys=Object.keys(row);
    return (applied || keys.length===Object.keys(after[i]).length) &&
      keys.every(function (id) {return row[id]===after[i][id];});
  });
}

function adjustmentAction(target,change,resource) {
  var node=target.node;
  if (change.kind==="layout") return planLayoutAdjustment(node,change);
  if (change.kind==="instance") {
    var source=resource.info;
    if (node.type!=="FRAME" || node.layoutMode!=="NONE" ||
        change.x+source.width>node.width || change.y+source.height>node.height)
      throw new Error("The component must fit inside an ordinary frame without auto layout.");
    return {kind:"instance",source:source,x:change.x,y:change.y,childCount:target.childCount};
  }
  // 写入样式会替代原填充，已有样式、变量、图片或混合填充一律不覆盖。
  var fills=node.fills;
  if (node.type!=="RECTANGLE" || typeof node.setFillStyleIdAsync!=="function" || node.fillStyleId!=="" ||
      !Array.isArray(fills) || fills.length>1 || (node.boundVariables && node.boundVariables.fills) ||
      (fills.length && (!solidSwatch(fills[0]) || (fills[0].boundVariables && Object.keys(fills[0].boundVariables).length))))
    throw new Error("Select a rectangle with no fill or one visible solid fill, without style or variable bindings.");
  return {kind:"paintStyle",source:resource.info,before:solidSwatch(fills[0]),beforeStyleId:""};
}

function adjustmentFill(node) {
  return JSON.stringify([node.fillStyleId,node.fills,node.boundVariables && node.boundVariables.fills]);
}

/** 预览仅读取选区与资源，写前对照相同目标、相同来源、相同原值和同一次批准。 */
async function previewAdjustment(input) {
  requireAdjustmentSlot();
  adjustmentKeys(input.change);
  var epoch=adjustmentEpoch, change=Object.assign({},input.change);
  var before=adjustmentTarget(input,change.kind);
  var paint=change.kind==="paintStyle" ? adjustmentFill(before.node) : null;
  var source=await adjustmentSource(change);
  requireAdjustmentSlot();
  var target=adjustmentTarget(input,change.kind), node=target.node;
  if (epoch!==adjustmentEpoch || before.snapshot!==target.snapshot || !matchingModes(before.modes,target.modes,false) ||
      (paint && paint!==adjustmentFill(node)))
    throw new Error("Selection or original values changed while reading resources.");
  var resource=adjustmentResource(change,source,node);
  var action=adjustmentAction(target,change,resource);
  var plan={planId:sessionDocumentId+"-adjust-"+(++editSequence),expiresAt:Date.now()+120000,
    documentId:input.documentId,pageId:input.pageId,nodeId:node.id,nodeName:node.name,
    width:node.width,height:node.height,action:action};
  pendingAdjustment={plan:plan,change:change,snapshot:target.snapshot,modes:target.modes,fill:paint,
    source:source,resource:resource.snapshot,approved:false};
  figma.ui.postMessage({type:"adjust-review",plan:plan});
  return plan;
}

function verifyAdjustment(request,source,applied,addedId) {
  if (pendingAdjustment!==request || request.plan.expiresAt<=Date.now() || pendingBatch || pendingCreation || editScope)
    throw new Error("Adjustment revoked or expired.");
  var target=adjustmentTarget(request.plan,request.change.kind,addedId);
  if (target.snapshot!==request.snapshot || !matchingModes(request.modes,target.modes,applied) ||
      (!applied && request.fill && adjustmentFill(target.node)!==request.fill))
    throw new Error("Selection or original values changed. Preview again.");
  var resource=adjustmentResource(request.change,source,target.node);
  if (resource.snapshot!==request.resource) throw new Error("Resource changed. Preview again.");
  if (!applied) adjustmentAction(target,request.change,resource);
  return target.node;
}

/** 仅面板可批准。迟到的消息不能为新计划授权或撤销新计划。 */
function reviewAdjustment(message) {
  var request=pendingAdjustment;
  if (!request || request.plan.planId!==message.planId) return;
  if (message.approved!==true) return clearAdjustment();
  if (request.applying) return;
  try {
    verifyAdjustment(request,request.source,false);
    request.approved=true;
    figma.ui.postMessage({type:"adjust-approved",planId:request.plan.planId});
  } catch (error) {
    clearAdjustment();
    publishAccess(error.message);
  }
}

/** 复用主组件创建实例，不拆分、不修改主组件。失败时只清理这次创建的节点。 */
async function appendLocalInstance(request,target,component) {
  var instance, id, action=request.plan.action;
  try {
    instance=component.createInstance();
    id=instance.id;
    target.appendChild(instance);
    instance.x=action.x;
    instance.y=action.y;
    var main=await instance.getMainComponentAsync();
    verifyAdjustment(request,component,true,id);
    if (!main || main.id!==component.id || instance.removed || instance.type!=="INSTANCE" ||
        instance.parent.id!==target.id || instance.x!==action.x || instance.y!==action.y ||
        instance.width!==action.source.width || instance.height!==action.source.height)
      throw new Error("Instance mismatch.");
    return {instanceId:id,componentId:main.id,x:instance.x,y:instance.y,width:instance.width,height:instance.height};
  } catch (_) {
    if (instance) {
      try {if (!instance.removed) instance.remove();} catch (ignored) {}
      var removed=false;
      try {removed=instance.removed===true;} catch (ignored) {}
      if (!removed) throw new Error("Instance cleanup unconfirmed. Inspect new node "+id+" before retrying.");
    }
    throw new Error("Instance could not be verified. No new instance remains.");
  }
}

/** 动态页面用异步接口绑定样式。若选区、来源或审批失效，只有仍属于本次操作的填充才可回退。 */
async function bindLocalStyle(request,target,style) {
  var before=target.fills, id=style.id;
  try {
    await target.setFillStyleIdAsync(id);
    verifyAdjustment(request,style,true);
    if (target.fillStyleId!==id || target.fills.length!==1 || !solidSwatch(target.fills[0]))
      throw new Error("Style mismatch.");
    return {styleId:id,before:request.plan.action.before,after:solidSwatch(target.fills[0])};
  } catch (_) {
    var restored=false;
    try {
      if (!target.removed && target.fillStyleId===id) target.fills=before;
      restored=!target.removed && adjustmentFill(target)===request.fill;
    } catch (ignored) {}
    if (!restored) throw new Error("Fill recovery unconfirmed. Inspect node "+request.plan.nodeId+" before retrying.");
    throw new Error("Style could not be verified. Original fills preserved.");
  }
}

/** 应用只接受计划号。异步获取资源后再复核一次，失败也要消费已使用的审批。 */
async function applyAdjustment(input) {
  var request=pendingAdjustment;
  if (!request || input.planId!==request.plan.planId || Object.keys(input).length!==1 ||
      !request.approved || request.applying) throw new Error("Approve this exact adjustment once in Figma first.");
  request.applying=true;
  var plan=request.plan;
  try {
    verifyAdjustment(request,request.source,false);
    var source=await adjustmentSource(request.change);
    var target=verifyAdjustment(request,source,false);
    var result;
    if (plan.action.kind==="instance") result=await appendLocalInstance(request,target,source);
    else if (plan.action.kind==="paintStyle") result=await bindLocalStyle(request,target,source);
    else result=applyLayoutAdjustment(target,plan.action);
    return {applied:true,kind:plan.action.kind,documentId:plan.documentId,pageId:plan.pageId,
      nodeId:plan.nodeId,result:result};
  } finally {
    if (pendingAdjustment===request) clearAdjustment();
  }
}
