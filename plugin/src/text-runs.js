// 同一组字段用于划分文字区间和检查整段替换。链接只检查是否存在，绝不转发目标。
var textRunFields = ["fontName","fontSize","fontWeight","textCase","textDecoration","lineHeight",
  "letterSpacing","fills","textStyleId","fillStyleId","boundVariables","hyperlink"];

/** 详情中的文字和区间共用同一截断位置，避免将表情的代理对拆开。 */
function previewCharacters(text) {
  return text.length <= 250 ? text : text.slice(0, textBoundary(text,250) ? 250 : 249);
}

/** 字体相同也可能有局部链接或样式覆盖。读取失败时不允许整段替换。 */
function plainTextRange(node) {
  if (node.hyperlink) return false;
  if (!node.characters) return true;
  if (typeof node.getStyledTextSegments !== "function") return false;
  try {
    var runs = node.getStyledTextSegments(textRunFields);
    return runs.length === 1 && runs[0].start === 0 && runs[0].end === node.characters.length && !runs[0].hyperlink;
  } catch (_) { return false; }
}

/** 仅保留排版和颜色，图片、渐变等复杂填充由切图交付。 */
function textPaint(paint) {
  var value = {type:paint.type,visible:paint.visible,opacity:paint.opacity};
  if (paint.type === "SOLID") value.color = paint.color;
  return value;
}

/** 区间沿用原文的 UTF-16 下标。详情只向 Figma 请求可见前缀。 */
function readTextRuns(node,usage,preview,usedStyles,budget) {
  if (node.type !== "TEXT" || !node.characters) return;
  var text = preview ? previewCharacters(node.characters) : node.characters;
  if (text.length < node.characters.length) usage.textRunsTruncated = true;
  var segments;
  try {
    segments = node.getStyledTextSegments(textRunFields,0,text.length);
  } catch (_) { /* 没有区间接口或字体不可读时仍保留节点级引用。 */ }
  if (!Array.isArray(segments) || !completeTextRanges(segments,text)) {
    usage.textRunsUnavailable = true;
    return;
  }
  if (segments.length > budget) throw new Error("Too many text runs. Select a smaller subtree (20000 maximum).");
  usage.textRuns = segments.map(function (segment,index) {
    var run = {start:segment.start,end:segment.end,fontName:segment.fontName,fontSize:segment.fontSize,
      fontWeight:segment.fontWeight,textCase:segment.textCase,textDecoration:segment.textDecoration,
      lineHeight:segment.lineHeight,letterSpacing:segment.letterSpacing};
    if (segment.hyperlink) run.hasLink = true;
    ["textStyleId","fillStyleId"].forEach(function (key) {
      if (segment[key]) {
        run[key] = segment[key];
        usedStyles.add(segment[key]);
      }
    });
    // 节点的绑定数组不能反推区间，区间关联只来自原生分段和对应画笔。
    function addBindings(source,prefix) {
      var bindings = [];
      collectBindings(source,null,bindings);
      bindings.forEach(function (binding) {
        binding.field = prefix + binding.field;
        binding.runIndex = index;
        usage.bindings.push(binding);
      });
    }
    addBindings(segment,"");
    if (Array.isArray(segment.fills)) run.fills = segment.fills.map(function (paint,i) {
      addBindings(paint,"fills." + i + ".");
      return textPaint(paint);
    });
    return run;
  });
}
