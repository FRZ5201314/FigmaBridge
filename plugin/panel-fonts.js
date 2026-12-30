/** 按文字图层计数。混排与缺失可重叠，只有缺失和无法读取需要展开核对。 */
function showFontSummary(fonts) {
  const summary = el("fontSummary"), button = el("showFonts");
  el("previewFonts").hidden = !fonts?.total;
  summary.textContent = "";
  button.hidden = true;
  if (!fonts?.total) return;
  const parts = [tr("文字 "+fonts.total+" 层",fonts.total+" text layers")];
  if (fonts.missing) parts.push(tr("缺失字体 "+fonts.missing+" 层",fonts.missing+" with missing fonts"));
  if (fonts.unknown) parts.push(tr("无法读取 "+fonts.unknown+" 层",fonts.unknown+" unreadable"));
  if (!fonts.missing && !fonts.unknown) parts.push(tr("未发现缺失字体","No missing fonts"));
  if (fonts.mixed) parts.push(tr("混合字体 "+fonts.mixed+" 层",fonts.mixed+" mixed"));
  summary.textContent = parts.join(" · ");
  button.hidden = !fonts.missing && !fonts.unknown;
  summary.setAttribute("data-warning",String(!button.hidden));
  button.textContent = tr("查看图层","View layers");
}

function fontReportOptions(report) {
  const options = {fontPage:report.fontPage};
  if (report.groups) options.fontGroups = true;
  else if (report.filter) options.fontFilter = report.filter;
  return options;
}

/** 只传沙箱发来的分组标记。筛选从第一页开始，返回分组或全部时恢复各自的页码。 */
function switchFontList(groups,filter) {
  const report = sliceReport;
  if (report?.fontPage == null || el("sliceRefresh").disabled) return;
  if (!report.filter) {
    if (!!report.groups === groups && !filter) return;
    if (report.groups) report.groupPage = report.fontPage;
    else report.allPage = report.fontPage;
  }
  report.groups = groups;
  report.filter = filter;
  report.fontPage = filter ? 0 : (groups ? report.groupPage : report.allPage) || 0;
  requestPreview();
  if (filter) el("sliceList").focus();
}

function clearFontModes() {
  el("fontModes").hidden = el("fontScope").hidden = true;
  el("fontFilterName").title = el("fontFilterName").textContent = el("fontMatchCount").textContent = "";
}

function fontGroupName(group) {
  if (group.kind==="face") return group.family+" · "+group.style;
  if (group.kind==="mixed") return tr("混合字体中有缺失","Mixed fonts with missing faces");
  if (group.kind==="unnamed") return tr("缺失字体名称不可读","Missing font name unavailable");
  return tr("无法确认是否缺失","Missing status unavailable");
}

function fontLayerCount(count) {
  return tr(count+" 层",count+(count===1 ? " layer" : " layers"));
}

/** 只渲染当前页的分组，显示截短名称。异步刷新或切换选区后旧按钮失效。 */
function drawFontGroups(message,list) {
  const data = message.fonts;
  el("fontNote").textContent = tr("可确认缺失的字体有 "+data.faceCount+" 种。混排和读取异常单独列出。",
    data.faceCount+" distinct missing fonts. Mixed and unreadable layers are listed separately.");
  if (!message.canRestore) el("sliceStatus").textContent = data.groups.length ?
    tr("选择分组查看对应的文字图层。","Choose a group to view its text layers.") :
    tr("没有需要检查的图层。","No layers need review.");
  data.groups.forEach((group,index)=>{
    const item = inspectElement("div","","font-group-row");
    item.setAttribute("role","listitem");
    const button = inspectElement("button","","font-group");
    button.type = "button";
    const rank = String(data.start+index+1), name = fontGroupName(group);
    const label = inspectElement("span","","slice-info");
    label.append(inspectElement("bdi",group.kind==="face" ? group.family : name,"clip slice-name"));
    if (group.kind==="face") label.append(inspectElement("bdi",group.style,"clip small"));
    button.title = name;
    button.append(inspectElement("span",rank,"font-rank"),label,
      inspectElement("strong",fontLayerCount(group.count)),inspectElement("span","›","muted"));
    button.setAttribute("aria-label",tr("查看 ","View ")+rank+" · "+name+" · "+fontLayerCount(group.count));
    button.onclick = ()=>{
      if (sliceReport?.groups && preview?.requestId===message.requestId) switchFontList(false,group.token);
    };
    item.append(button);
    list.append(item);
  });
}

/** 每次翻页重新检查原稿，受影响的图层减少时采用沙箱返回的实际页码。 */
function drawFontReport(message,list) {
  const data = message?.fonts, rows = data?.rows || [];
  el("sliceTitle").textContent = tr("字体检查","Font check");
  el("sliceSummary").textContent = !message ? tr("正在检查字体…","Checking fonts…") :
    message.error || el("fontSummary").textContent || tr("没有可见文字图层。","No visible text layers.");
  el("fontNote").textContent = tr("按图层统计，混合字体也可能缺失。预检不会加载或替换字体。",
    "Counts are per layer. Mixed fonts can also be missing. No fonts are loaded or replaced.");
  clearFontModes();
  el("fontModes").hidden = false;
  el("fontAll").textContent = tr("全部图层","All layers");
  el("fontGroups").textContent = tr("按字体分组","Group by font");
  el("fontAll").disabled = el("fontGroups").disabled = !message;
  el("fontAll").setAttribute("aria-pressed",String(!sliceReport.groups && !sliceReport.filter));
  el("fontGroups").setAttribute("aria-pressed",String(!!sliceReport.groups));
  drawReportPager(data);
  if (data?.groups) return drawFontGroups(message,list);
  if (data?.filter) {
    el("fontScope").hidden = false;
    el("fontFilterName").title = el("fontFilterName").textContent = fontGroupName(data.filter);
    el("fontMatchCount").textContent = fontLayerCount(data.filter.count);
    if (!rows.length) el("fontNote").textContent = tr("当前分组已无匹配图层。可返回全部图层或重新选择分组。",
      "No layers match this group now. Show all layers or choose another group.");
  }
  rows.forEach((row,i)=>{
    const item = inspectElement("div","","slice-entry");
    item.setAttribute("role","listitem");
    const info = inspectElement("div","","slice-info");
    const name = inspectElement("div",row.name || tr("文字图层","Text layer"),"slice-name clip");
    name.title = name.textContent;
    const path = row.pathUnavailable ? inspectElement("div",tr("路径不可用","Path unavailable"),"small") : slicePath(row,rows);
    const status = row.missing ? tr("缺失字体","Missing font") : tr("无法读取","Unreadable");
    const font = row.mixed ? tr("混合字体","Mixed fonts") : row.family ? row.family+" · "+row.style : "";
    const line = inspectElement("div","","row");
    line.append(inspectElement("span",status,"font-issue"));
    info.append(name,path,line);
    const rank = data.start+i+1;
    const actions = previewRowActions(item,i,rank,name.textContent,path,!!row.pathUnavailable);
    item.append(inspectElement("span",String(rank),"font-rank"),info);
    if (row.mixed && !row.pathUnavailable) {
      addLayerDetail(item,line,font,tr("查看使用的字体","View fonts used"),i,rank,name.textContent,"mixed-fonts");
    } else {
      const face = inspectElement("bdi",font,"small clip");
      face.title = font;
      line.append(face);
    }
    item.append(actions);
    list.append(item);
    sliceReport.entries.push(item);
  });
}

/** 缺失标记属于图层，具体字体只按字体族与样式显示是否在可用列表中。 */
function drawMixedFonts(panel,data) {
  for (const face of data.faces) {
    const status = face.listed==null ? tr("未核对","Not checked") :
      face.listed ? tr("列为可用","Listed") : tr("未列出","Not listed");
    const row = inspectElement("div","","row detail-row");
    const label = inspectElement("div","","slice-info");
    label.append(inspectElement("bdi",face.family+" · "+face.style));
    if (face.labelTruncated) label.append(inspectElement("span",tr("（名称已截短）"," (shortened)"),"small"));
    row.append(label,inspectElement("span",status,"small"));
    panel.append(row);
  }
  panel.append(inspectElement("div",data.faces.some(face=>face.listed==null) ?
    tr("无法获取 Figma 可用列表，仅显示此层使用的字体。","Figma’s font list is unavailable. Only usage is shown.") :
    tr("缺失提示针对整层。这里仅按字体族和样式核对 Figma 可用列表。",
      "Missing font warnings apply to the layer. This checks family and style against Figma’s available fonts."),"small"));
}
