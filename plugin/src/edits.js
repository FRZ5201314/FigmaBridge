// 权限只存活于插件主线程。编辑授权固定到当前单一选区，每次只允许成功应用一次。
var exportAllowed = false;
var editScope = null;
var pendingEdit = null;
var pendingBatch = null;
var editSequence = 0;

function publishAccess(error) {
  figma.ui.postMessage({type:"access", exportAllowed:exportAllowed,
    editNodeId:editScope ? editScope.nodeId : "", error:error || ""});
}

function clearEditAccess() {
  // 即使临时切换后回到同一图层，也不能沿用异步读取资源前的授权。
  adjustmentEpoch++;
  clearAdjustment();
  editScope = null;
  pendingEdit = null;
  if (pendingBatch) clearBatch();
  if (pendingCreation) clearCreation();
  publishAccess();
}

function selectedTarget() {
  var selection = figma.currentPage.selection;
  if (!selection || selection.length !== 1) throw new Error("Select a single layer.");
  return editableLayer(selection[0]);
}

// 单项和批量操作遵守同一套锁定、组件及页面边界。
function editableLayer(node) {
  for (var parent = node; parent && parent.type !== "PAGE"; parent = parent.parent) {
    if (parent.locked || parent.type === "COMPONENT" || parent.type === "COMPONENT_SET" || parent.type === "INSTANCE")
      throw new Error("Locked layers, components and instances cannot be edited.");
  }
  if (node.removed || owningPage(node) !== figma.currentPage) throw new Error("Selection expired.");
  return node;
}

/** 只允许插件 UI 改变授权。智能体命令只能查询权限。 */
function setEditAccess(active) {
  clearEditAccess();
  if (!active) return;
  try {
    var node = selectedTarget();
    editScope = {nodeId:node.id, pageId:figma.currentPage.id, documentId:documentIdentity()};
    publishAccess();
  } catch (error) { publishAccess(error.message); }
}

function checkEditTarget(input) {
  var node = selectedTarget();
  if (!editScope || editScope.documentId !== documentIdentity() || editScope.pageId !== figma.currentPage.id ||
      editScope.nodeId !== node.id || input.documentId !== editScope.documentId ||
      input.pageId !== editScope.pageId || input.nodeId !== editScope.nodeId)
    throw new Error("Enable one edit for this selected layer in the plugin.");
  return node;
}

function textFont(node) {
  if (node.type !== "TEXT" || node.hasMissingFont || !node.fontName || hasMixedTextStyles(node) ||
      (node.boundVariables && node.boundVariables.characters) || !plainTextRange(node))
    throw new Error("Only plain text with one available font, uniform styling and no links can be edited.");
  return {family:node.fontName.family,style:node.fontName.style};
}

/** 预览只缓存本次变更，最终应用不接受另一份替换内容。 */
function previewEdit(input) {
  var node = checkEditTarget(input);
  var change = editChange(node,input);
  pendingEdit = Object.assign(change,{planId:sessionDocumentId + "-" + (++editSequence),
    documentId:input.documentId,pageId:input.pageId,expiresAt:Date.now()+120000});
  return pendingEdit;
}

function editChange(node,input) {
  if ((input.field !== "name" && input.field !== "characters") ||
      typeof input.value !== "string" || input.value.length > (input.field === "name" ? 160 : 4000) ||
      !input.value.trim()) throw new Error("Invalid field or replacement.");
  var isText = input.field === "characters";
  var font = isText ? textFont(node) : null;
  var before = node[input.field];
  if (before === input.value) throw new Error("No change requested.");
  return {nodeId:node.id, parentId:node.parent.id, field:input.field, before:before, after:input.value,font:font};
}

/** 加载字体可能让出执行权，返回时再校验一次节点、原值与当前授权。 */
async function applyEdit(input) {
  var plan = pendingEdit;
  if (!plan || plan.planId !== input.planId) throw new Error("Unknown or consumed edit plan.");
  function recheck() {
    var node = checkEditTarget(plan);
    if (pendingEdit !== plan || Date.now() >= plan.expiresAt || node.parent.id !== plan.parentId ||
        node[plan.field] !== plan.before || plan.font && JSON.stringify(textFont(node)) !== JSON.stringify(plan.font))
      throw new Error("Edit target changed or plan expired.");
    return node;
  }
  try {
    recheck();
    if (plan.font) await figma.loadFontAsync(plan.font);
    var node = recheck();
    node[plan.field] = plan.after;
    if (node[plan.field] !== plan.after) throw new Error("Change unconfirmed. Inspect the layer before retrying.");
    return {applied:true, nodeId:node.id, field:plan.field, value:node[plan.field]};
  } finally { clearEditAccess(); }
}
