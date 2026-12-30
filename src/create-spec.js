/** 服务与插件共用创建约束。父项只能引用本次列表中更早的画框，无法借此移动原稿节点。 */
export function planCreatedLayers(layers) {
  if (!Array.isArray(layers) || !layers.length || layers.length>20)
    throw new Error("Provide 1–20 layers starting with one FRAME.");
  var rows = [], offsets = [];
  function fail(why) { throw new Error("Layer "+index+": "+why); }
  function number(value,min,max) {
    if (!Number.isSafeInteger(value) || value<min || value>max) fail("Expected an integer in "+min+".."+max+".");
    return value;
  }
  function label(value,max) {
    if (typeof value!=="string" || !value.trim() || value.length>max || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value))
      fail("Invalid layer or font name.");
    return value;
  }
  for (var index=0; index<layers.length; index++) {
    var item = layers[index];
    if (!item || typeof item!=="object" || Array.isArray(item) ||
        ["FRAME","RECTANGLE","TEXT"].indexOf(item.type)<0) fail("Unsupported layer type.");
    var frame = item.type==="FRAME", text = item.type==="TEXT";
    var allowed = ["type","name","width","height","fill","x","y"];
    if (index) allowed.push("parent");
    if (text) allowed.push("text","fontSize","fontFamily","fontStyle");
    else allowed.push("radius");
    if (frame) allowed.push("layout","gap","padding");
    if (Object.keys(item).some(function (key) { return allowed.indexOf(key)<0; })) fail("Unexpected layer property.");
    if (!index && !frame) fail("The root must be a FRAME.");
    var row = {type:item.type,name:label(item.name,160),width:number(item.width,1,8192),height:number(item.height,1,8192)};
    var parent = null;
    if (index) {
      row.parent = number(item.parent,0,index-1);
      parent = rows[row.parent];
      if (parent.type!=="FRAME") fail("Parent must be an earlier FRAME.");
    }
    if (parent && parent.layout!=="NONE") {
      if (item.x!==undefined || item.y!==undefined) fail("Omit x and y inside auto layout.");
      var vertical = parent.layout==="VERTICAL";
      row.x = parent.padding + (vertical ? 0 : offsets[row.parent]);
      row.y = parent.padding + (vertical ? offsets[row.parent] : 0);
      offsets[row.parent] += (vertical ? row.height : row.width)+parent.gap;
    } else {
      row.x = number(item.x===undefined ? 0 : item.x,0,1000000);
      row.y = number(item.y===undefined ? 0 : item.y,0,1000000);
    }
    if (parent && (row.x+row.width>parent.width-parent.padding || row.y+row.height>parent.height-parent.padding))
      fail("Layer exceeds its parent. Check size, gap and padding.");
    if (item.fill!==undefined || !frame) {
      var color = text && item.fill===undefined ? "#000000" : item.fill;
      if (typeof color!=="string" || !/^#[0-9a-fA-F]{6}$/.test(color)) fail("Use a solid #RRGGBB fill.");
      row.fill = color.toUpperCase();
    }
    if (text) {
      if (typeof item.text!=="string" || !item.text.trim() || item.text.length>1000 ||
          /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(item.text)) fail("Invalid text.");
      row.text = item.text;
      row.fontFamily = label(item.fontFamily===undefined ? "Inter" : item.fontFamily,80);
      row.fontStyle = label(item.fontStyle===undefined ? "Regular" : item.fontStyle,80);
      row.fontSize = number(item.fontSize===undefined ? 16 : item.fontSize,1,512);
    } else row.radius = number(item.radius===undefined ? 0 : item.radius,0,Math.floor(Math.min(row.width,row.height)/2));
    if (frame) {
      row.layout = item.layout===undefined ? "NONE" : item.layout;
      if (["NONE","VERTICAL","HORIZONTAL"].indexOf(row.layout)<0) fail("Invalid layout.");
      row.padding = number(item.padding===undefined ? 0 : item.padding,0,Math.floor(Math.min(row.width,row.height)/2));
      row.gap = number(item.gap===undefined ? 0 : item.gap,0,8192);
      if (row.layout==="NONE" && (row.gap || row.padding)) fail("Spacing requires auto layout.");
      offsets[index] = 0;
    }
    rows.push(row);
  }
  return rows;
}
