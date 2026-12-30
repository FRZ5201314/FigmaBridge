// 字段仅允许映射到列出的 Figma 数值属性，拒绝向节点写入任意键。
var layoutProperties = {gap:"itemSpacing",top:"paddingTop",right:"paddingRight",bottom:"paddingBottom",left:"paddingLeft"};

function adjustmentKeys(change) {
  if (!change || typeof change!=="object" || Array.isArray(change)) throw new Error("Specify a single adjustment.");
  var allowed=change.kind==="layout" ? Object.keys(layoutProperties)
    : change.kind==="instance" ? ["sourceId","x","y"] : change.kind==="paintStyle" ? ["sourceId"] : [];
  if (!allowed.length || Object.keys(change).some(function (k) {return k!=="kind" && allowed.indexOf(k)<0;}))
    throw new Error("Unsupported adjustment or field.");
  var fields=allowed.filter(function (k) {return Object.prototype.hasOwnProperty.call(change,k);});
  if (!fields.length || (change.kind!=="layout" && fields.length!==allowed.length))
    throw new Error("Incomplete adjustment.");
  fields.forEach(function (k) {
    if (k!=="sourceId" && (!Number.isInteger(change[k]) || change[k]<0 || change[k]>8192))
      throw new Error("Use whole numbers from 0 to 8192.");
  });
  return fields;
}

/** 单行、固定尺寸的自动布局不会因调整间距改变父级的布局。先核对所有参与排版的直接子级。 */
function planLayoutAdjustment(node,change) {
  var horizontal=node.layoutMode==="HORIZONTAL";
  if (node.type!=="FRAME" || (!horizontal && node.layoutMode!=="VERTICAL") ||
      node.layoutWrap==="WRAP" || node.primaryAxisSizingMode!=="FIXED" || node.counterAxisSizingMode!=="FIXED")
    throw new Error("Select a fixed-size, non-wrapping auto layout frame.");
  var before={}, after={}, changed=[];
  Object.keys(layoutProperties).forEach(function (k) {
    var key=layoutProperties[k];
    before[k]=after[k]=node[key];
    if (!Number.isFinite(before[k])) throw new Error("Layout values unavailable.");
    if (change[k]===undefined || change[k]===before[k]) return;
    if ((node.boundVariables && node.boundVariables[key]) || (k==="gap" && node.primaryAxisAlignItems==="SPACE_BETWEEN"))
      throw new Error("Cannot override a variable binding or automatic spacing.");
    after[k]=change[k];
    changed.push({field:k,before:before[k],after:after[k]});
  });
  if (!changed.length) throw new Error("No layout values would change.");
  var rows=flowChildren(node);
  var main=0,cross=0;
  rows.forEach(function (c) {
    if (c.locked || c.layoutGrow || c.layoutAlign==="STRETCH" || c.rotation ||
        !Number.isFinite(c.width) || !Number.isFinite(c.height))
      throw new Error("Use unlocked, fixed, unrotated children for spacing changes.");
    main+=horizontal ? c.width : c.height;
    cross=Math.max(cross,horizontal ? c.height : c.width);
  });
  var gap=node.primaryAxisAlignItems==="SPACE_BETWEEN" ? 0 : after.gap;
  main+=Math.max(0,rows.length-1)*gap;
  var width=(horizontal ? main : cross)+after.left+after.right;
  var height=(horizontal ? cross : main)+after.top+after.bottom;
  if (width>node.width+.001 || height>node.height+.001) throw new Error("The adjusted layout would overflow the frame.");
  return {kind:"layout",mode:node.layoutMode,items:rows.length,changes:changed};
}

function flowChildren(node) {
  return getChildren(node).filter(function (c) {return c.visible!==false && c.layoutPositioning!=="ABSOLUTE";});
}

/** 失败时仅回退已尝试的字段，回读全部原值后才能宣称恢复成功。 */
function applyLayoutAdjustment(node,action) {
  var touched=[];
  try {
    action.changes.forEach(function (change) {
      touched.push(change);
      node[layoutProperties[change.field]]=change.after;
    });
    if (touched.some(function (c) {return node[layoutProperties[c.field]]!==c.after;}))
      throw new Error("Unable to verify layout.");
    // 描边、基线对齐等会影响宿主最终排版。回读实际位置，不能只依赖预估。
    if (flowChildren(node).some(function (c) {
      return !(c.x>=-.001 && c.y>=-.001 && c.x+c.width<=node.width+.001 && c.y+c.height<=node.height+.001);
    })) throw new Error("Layout overflow after reflow.");
    return {changes:action.changes};
  } catch (_) {
    touched.reverse().forEach(function (c) {
      try {
        var key=layoutProperties[c.field];
        if (node[key]!==c.before) node[key]=c.before;
      } catch (ignored) {}
    });
    if (touched.some(function (c) {return node[layoutProperties[c.field]]!==c.before;}))
      throw new Error("Layout recovery unconfirmed. Inspect the selected frame before retrying.");
    throw new Error("Layout update failed. Original spacing restored.");
  }
}
