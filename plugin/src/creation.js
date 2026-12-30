// 创建有独立的审批记录。导出、改名或文字替换的开关均不能批准创建。
var pendingCreation = null;

function clearCreation() {
  if (!pendingCreation) return;
  var id = pendingCreation.plan.planId;
  pendingCreation = null;
  figma.ui.postMessage({type:"create-review",plan:null,planId:id});
}

/** 只在选中的普通画框内追加新树。避免父级自动布局因插入图层而重排已有内容。 */
function creationTarget(input) {
  var target = selectedTarget();
  if (input.documentId!==documentIdentity() || input.pageId!==figma.currentPage.id || input.nodeId!==target.id)
    throw new Error("Creation requires the same selected frame, page and document.");
  if (target.type!=="FRAME" || target.layoutMode!=="NONE" ||
      !Number.isFinite(target.width) || !Number.isFinite(target.height))
    throw new Error("Select an ordinary frame without auto layout.");
  var path = [];
  for (var n=target; n && n.type!=="PAGE"; n=n.parent) {
    if (n.visible===false || n.removed) throw new Error("The target frame must be visible.");
    path.push(n.id);
  }
  // 仅在沙箱对照直接子层及几何信息，避免审批期间目标被移组或换稿。
  var children = getChildren(target);
  var snapshot = JSON.stringify([path,target.name,target.width,target.height,target.x,target.y,target.rotation,
    children.map(function (c) {return [c.id,c.x,c.y,c.width,c.height,c.visible];})]);
  return {node:target,snapshot:snapshot,count:children.length};
}

/** 预览不创建图层、不加载字体。只缓存规范化后的固定参数，审批和提交只认计划号。 */
function previewCreation(input) {
  ensureNoAdjustment();
  if (pendingCreation && pendingCreation.plan.expiresAt<=Date.now()) clearCreation();
  if (pendingBatch && pendingBatch.plan.expiresAt<=Date.now()) clearBatch();
  if (pendingCreation || pendingBatch || editScope)
    throw new Error("Finish or dismiss the current review and turn off single-layer editing first.");
  var target = creationTarget(input), node = target.node;
  var layers = planCreatedLayers(input.layers), root = layers[0];
  if (root.x+root.width>node.width || root.y+root.height>node.height)
    throw new Error("The new frame must fit inside the selected frame.");
  var plan = {planId:sessionDocumentId+"-create-"+(++editSequence),expiresAt:Date.now()+120000,
    documentId:input.documentId,pageId:input.pageId,nodeId:node.id,nodeName:node.name,
    width:node.width,height:node.height,childCount:target.count,layers:layers};
  pendingCreation = {plan:plan,snapshot:target.snapshot,approved:false};
  figma.ui.postMessage({type:"create-review",plan:plan});
  return plan;
}

function verifyCreation(request) {
  if (pendingCreation!==request || request.plan.expiresAt<=Date.now() || pendingBatch || editScope)
    throw new Error("Creation revoked or expired.");
  var target = creationTarget(request.plan);
  if (target.snapshot!==request.snapshot) throw new Error("Target changed. Preview creation again.");
  return target.node;
}

/** 仅从本地面板调用，拒绝其他计划和过期计时器的授权或撤销。 */
function reviewCreation(message) {
  var request = pendingCreation;
  if (!request || message.planId!==request.plan.planId) return;
  if (message.approved!==true) return clearCreation();
  try {
    verifyCreation(request);
    request.approved = true;
    figma.ui.postMessage({type:"create-approved",planId:request.plan.planId});
  } catch (error) {
    clearCreation();
    publishAccess(error.message);
  }
}

function creationColor(hex) {
  var rgb = parseInt(hex.slice(1),16);
  return {r:(rgb>>16)/255,g:((rgb>>8)&255)/255,b:(rgb&255)/255};
}

function newPlannedNode(row,made) {
  var node = row.type==="FRAME" ? figma.createFrame() :
    row.type==="RECTANGLE" ? figma.createRectangle() : figma.createText();
  // 工厂返回即登记，后续任意 setter 失败也能精确清理。
  made.push({node:node,id:node.id});
  if (row.type==="TEXT") {
    node.fontName = {family:row.fontFamily,style:row.fontStyle};
    node.fontSize = row.fontSize;
    node.characters = row.text;
    node.textAutoResize = "NONE";
  } else {
    node.cornerRadius = row.radius;
    if (row.type==="FRAME" && row.layout!=="NONE") {
      node.layoutMode = row.layout;
      node.primaryAxisSizingMode = "FIXED";
      node.counterAxisSizingMode = "FIXED";
      node.primaryAxisAlignItems = node.counterAxisAlignItems = "MIN";
      node.itemSpacing = row.gap;
      node.paddingTop = node.paddingRight = node.paddingBottom = node.paddingLeft = row.padding;
    }
  }
  node.name = row.name;
  node.fills = row.fill ? [{type:"SOLID",color:creationColor(row.fill)}] : [];
  node.resize(row.width,row.height);
  return node;
}

/** 完成布局后读回原生属性。未确认的写入不能报告成功。 */
function confirmCreatedNode(node,parent,row) {
  var fills = node.fills, color = row.fill && creationColor(row.fill);
  var paintOk = !color ? fills.length===0 : fills.length===1 && fills[0].type==="SOLID" &&
    ["r","g","b"].every(function (k) {return Math.abs(fills[0].color[k]-color[k])<0.001;});
  var boundsOk = ["x","y","width","height"].every(function (k) {return Math.abs(node[k]-row[k])<0.01;});
  if (!paintOk || !boundsOk || node.parent!==parent || node.type!==row.type || node.name!==row.name ||
      (row.type==="TEXT" ? node.textAutoResize!=="NONE" || node.characters!==row.text || node.fontName.family!==row.fontFamily ||
        node.fontName.style!==row.fontStyle || node.fontSize!==row.fontSize : node.cornerRadius!==row.radius) ||
      (row.type==="FRAME" && (node.layoutMode!==row.layout || (row.layout!=="NONE" &&
        (node.primaryAxisSizingMode!=="FIXED" || node.counterAxisSizingMode!=="FIXED" ||
         node.primaryAxisAlignItems!=="MIN" || node.counterAxisAlignItems!=="MIN" ||
         node.itemSpacing!==row.gap || node.paddingTop!==row.padding || node.paddingLeft!==row.padding ||
         node.paddingRight!==row.padding || node.paddingBottom!==row.padding)))))
    throw new Error("Created layer does not match its approved plan.");
  return {nodeId:node.id,parentId:parent.id,type:node.type,name:node.name,x:node.x,y:node.y,width:node.width,height:node.height};
}

/** 字体加载是唯一异步阶段。复核后连续构造新树，最后才把树根加入目标。 */
async function applyCreation(input) {
  var request = pendingCreation;
  if (!request || input.planId!==request.plan.planId || !request.approved || request.applying)
    throw new Error("Approve this exact creation plan once in Figma first.");
  request.applying = true;
  var plan = request.plan, made = [];
  try {
    verifyCreation(request);
    var fonts = new Map();
    plan.layers.forEach(function (row) {
      if (row.type!=="TEXT") return;
      var font = {family:row.fontFamily,style:row.fontStyle};
      fonts.set(JSON.stringify(font),font);
    });
    try {
      await Promise.all(Array.from(fonts.values()).map(function (font) {return figma.loadFontAsync(font);}));
    } catch (_) { throw new Error("A required font could not be loaded. No layers created."); }
    var target = verifyCreation(request);
    try {
      plan.layers.forEach(function (row,i) {
        var node = newPlannedNode(row,made);
        if (i) {
          var parent = made[row.parent].node;
          parent.appendChild(node);
          if (parent.layoutMode==="NONE") { node.x=row.x; node.y=row.y; }
        }
      });
      var root = made[0].node;
      target.appendChild(root);
      root.x = plan.layers[0].x;
      root.y = plan.layers[0].y;
      var results = plan.layers.map(function (row,i) {
        return confirmCreatedNode(made[i].node,i ? made[row.parent].node : target,row);
      });
      return {applied:true,documentId:plan.documentId,pageId:plan.pageId,nodeId:target.id,rootId:root.id,layers:results};
    } catch (_) {
      // 只移除本次新建对象，绝不按名称扫描或撤销用户操作。父层删除可能同时清理子层。
      for (var i=made.length-1; i>=0; i--) {
        try { made[i].node.remove(); } catch (ignored) {}
      }
      var left = made.filter(function (entry) {
        try {return entry.node.removed!==true;} catch (ignored) {return true;}
      }).map(function (entry) {return entry.id;});
      if (left.length) {
        var warning = "Creation cleanup unconfirmed. Check new node IDs before retrying. "+left.join(", ");
        publishAccess(warning);
        throw new Error(warning);
      }
      throw new Error("Creation could not be verified. No new layers remain.");
    }
  } finally {
    if (pendingCreation===request) clearCreation();
  }
}
