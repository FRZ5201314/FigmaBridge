/** 每个选中图层恰好对应一项修改，顺序由计划指定，不能借父级权限修改子项。 */
function batchTargets(input) {
  var selection = figma.currentPage.selection || [], changes = input.changes;
  if (input.documentId !== documentIdentity() || input.pageId !== figma.currentPage.id ||
      !Array.isArray(changes) || changes.length < 2 || changes.length > 20 || selection.length !== changes.length)
    throw new Error("Select exactly the 2–20 layers in this batch on the specified page.");
  var byId = new Map();
  selection.forEach(function (node) { byId.set(node.id,editableLayer(node)); });
  return changes.map(function (change) {
    var node = byId.get(change.nodeId);
    if (!node) throw new Error("Each selected layer must appear exactly once.");
    byId.delete(node.id);
    return node;
  });
}

function clearBatch() {
  pendingBatch = null;
  figma.ui.postMessage({type:"batch-review",plan:null});
}

/** 预览不授予写入权限。审批状态留在沙箱，智能体只收到计划内容。 */
function previewBatch(input) {
  ensureNoAdjustment();
  if (pendingCreation && pendingCreation.plan.expiresAt<=Date.now()) clearCreation();
  if (pendingCreation) throw new Error("Finish or dismiss the creation plan first.");
  if (pendingBatch && pendingBatch.plan.expiresAt > Date.now())
    throw new Error("Review or dismiss the current batch in Figma first.");
  if (pendingBatch) clearBatch();
  var nodes = batchTargets(input);
  var plan = {planId:sessionDocumentId + "-batch-" + (++editSequence),documentId:input.documentId,
    pageId:input.pageId,expiresAt:Date.now()+120000,changes:input.changes.map(function (change,i) {
      var item = editChange(nodes[i],change);
      item.nodeName = nodes[i].name;
      return item;
    })};
  pendingBatch = {plan:plan,approved:false};
  figma.ui.postMessage({type:"batch-review",plan:plan});
  return plan;
}

function verifyBatch(batch) {
  if (pendingBatch !== batch || Date.now() >= batch.plan.expiresAt) throw new Error("Batch revoked or expired.");
  var nodes = batchTargets(batch.plan);
  batch.plan.changes.forEach(function (change,i) {
    var node = nodes[i];
    if (node.parent.id !== change.parentId || node.name !== change.nodeName || node[change.field] !== change.before ||
        change.font && JSON.stringify(textFont(node)) !== JSON.stringify(change.font))
      throw new Error("Layer or font changed. Preview the batch again.");
  });
  return nodes;
}

// 只由插件面板回传当前预览的标识，旧面板或旧计时器不能批准另一批。
function reviewBatch(message) {
  if (!pendingBatch || pendingBatch.plan.planId !== message.planId) return;
  if (message.approved !== true) return clearBatch();
  try {
    verifyBatch(pendingBatch);
    pendingBatch.approved = true;
    figma.ui.postMessage({type:"batch-approved",planId:message.planId});
  } catch (error) {
    clearBatch();
    publishAccess(error.message);
  }
}

/** 所有字体加载完成后再次整批预检。写入期不让出执行权，意外失败只报告实际状态，不盲目回写。 */
async function applyBatch(input) {
  var batch = pendingBatch;
  if (!batch || batch.plan.planId !== input.planId) throw new Error("Unknown or consumed batch.");
  if (!batch.approved) throw new Error("Review and approve this exact batch in Figma first.");
  var changes = batch.plan.changes;
  try {
    verifyBatch(batch);
    var fonts = new Map();
    changes.forEach(function (change) {
      if (change.font) fonts.set(JSON.stringify(change.font),change.font);
    });
    await Promise.all(Array.from(fonts.values()).map(function (font) { return figma.loadFontAsync(font); }));
    var nodes = verifyBatch(batch);
    var results = changes.map(function (change) {
      return {nodeId:change.nodeId,field:change.field,state:"skipped"};
    });
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i], change = changes[i];
      try {
        // 前一项可能触发 Figma 的自动命名等连带变化。
        if (node[change.field] !== change.before) { results[i].state = "changed"; break; }
        results[i].state = "unconfirmed";
        node[change.field] = change.after;
        if (node[change.field] !== change.after) break;
        results[i].state = "applied";
      } catch (_) { results[i].state = "unconfirmed"; break; }
    }
    return {applied:results.every(function (r) { return r.state === "applied"; }),results:results};
  } finally {
    if (pendingBatch === batch) clearBatch();
  }
}
