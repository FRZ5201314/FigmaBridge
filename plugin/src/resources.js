/** 仅枚举当前页可见的本地组件和当前文件的单色样式，不载入其他页面或导入远程库。 */
function resourceScope(input) {
  if (input.documentId!==documentIdentity() || input.pageId!==figma.currentPage.id)
    throw new Error("Resources require the current document and page.");
  return figma.currentPage;
}

function localComponentInfo(node,page) {
  if (!node || node.removed || node.type!=="COMPONENT" || node.remote!==false || owningPage(node)!==page ||
      !(node.width>0 && node.height>0) || node.rotation) return null;
  for (var p=node; p && p.type!=="PAGE"; p=p.parent) {
    if (p.visible===false || p.type==="INSTANCE" || (p!==node && p.type==="COMPONENT")) return null;
  }
  var parent = node.parent;
  return {id:node.id,name:node.name,width:node.width,height:node.height,
    setName:parent.type==="COMPONENT_SET" ? parent.name : "",
    setId:parent.type==="COMPONENT_SET" ? parent.id : ""};
}

// 面板同时呈现色值、透明度和变量来源，不把默认模式的颜色承诺为实例的最终外观。
function solidSwatch(paint) {
  if (!paint || paint.type!=="SOLID" || !paint.color || paint.visible===false) return null;
  var c=paint.color;
  var hex=[c.r,c.g,c.b].map(function (v) {return ("0"+Math.round(v*255).toString(16)).slice(-2);});
  return {color:"#"+hex.join("").toUpperCase(),opacity:paint.opacity===undefined ? 1 : paint.opacity,
    variableId:paint.boundVariables && paint.boundVariables.color ? paint.boundVariables.color.id : ""};
}

function localStyleInfo(style) {
  if (!style || style.type!=="PAINT" || style.remote!==false || style.paints.length!==1) return null;
  var sample=solidSwatch(style.paints[0]);
  if (!sample) return null;
  return {id:style.id,name:style.name,swatch:sample};
}

/** 按名称检索可复用资源。重名结果保留独立 ID，调用方不能只凭名称写入。 */
async function listLocalResources(input) {
  var page=resourceScope(input), components=input.kind==="component";
  if (!components && input.kind!=="paintStyle") throw new Error("Unknown resource type.");
  var query=input.query===undefined ? "" : input.query, offset=input.offset===undefined ? 0 : input.offset;
  var limit=input.limit===undefined ? 25 : input.limit;
  if (typeof query!=="string" || query.length>160 || !Number.isInteger(offset) || offset<0 ||
      !Number.isInteger(limit) || limit<1 || limit>100) throw new Error("Invalid resource query.");
  var needle=query.trim().toLowerCase();
  var rows=components ? page.findAllWithCriteria({types:["COMPONENT"]}) : await figma.getLocalPaintStylesAsync();
  resourceScope(input);
  var total=0, items=[];
  rows.forEach(function (entry) {
    var info=components ? localComponentInfo(entry,page) : localStyleInfo(entry);
    if (!info || ((info.setName || "")+" "+info.name).toLowerCase().indexOf(needle)<0) return;
    if (total>=offset && items.length<limit) items.push(info);
    total++;
  });
  return {documentId:input.documentId,pageId:page.id,kind:input.kind,total:total,items:items,
    nextOffset:offset+items.length<total ? offset+items.length : undefined};
}

/** 正式提交按 ID 重新取资源，审批前后的名称、几何和绘制内容必须匹配。 */
async function adjustmentSource(change) {
  if (change.kind==="layout") return null;
  if (typeof change.sourceId!=="string" || !change.sourceId || change.sourceId.length>512)
    throw new Error("Use the exact local resource ID.");
  return change.kind==="instance" ? figma.getNodeByIdAsync(change.sourceId) : figma.getStyleByIdAsync(change.sourceId);
}

function adjustmentResource(change,source,target) {
  if (change.kind==="layout") return {};
  var instance=change.kind==="instance";
  var info=instance ? localComponentInfo(source,figma.currentPage) : localStyleInfo(source);
  if (!info || info.id!==change.sourceId)
    throw new Error("Select a visible local component on this page or a local solid paint style.");
  if (!instance) return {info:info,snapshot:JSON.stringify([info,source.paints])};
  for (var parent=source.parent;parent;parent=parent.parent)
    if (parent.id===target.id) throw new Error("Use a component outside the selected frame.");
  // 快照只留在沙箱。节点或绘制变化要求重审，不向 MCP 返回组件子树的私有数据。
  var stack=[source], rows=[];
  while (stack.length) {
    var n=stack.pop(), children=getChildren(n);
    if (rows.length+stack.length+children.length>=2000) throw new Error("Component exceeds 2000 layers.");
    var layout={};
    readLayout(n,layout,n.parent.type==="PAGE" ? null : n.parent.layoutMode);
    rows.push([n.id,n.parent.id,n.name,n.type,n.visible,n.width,n.height,n.relativeTransform,n.opacity,
      n.fills,n.strokes,n.effects,n.cornerRadius,n.characters,n.fontName,n.fontSize,n.boundVariables,
      n.fillStyleId,n.strokeStyleId,n.effectStyleId,n.textStyleId,n.explicitVariableModes,layout]);
    for (var i=children.length-1;i>=0;i--) stack.push(children[i]);
  }
  return {info:info,snapshot:JSON.stringify([info,rows])};
}
