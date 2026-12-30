/** 单独请求图片检查，避免翻页时重新估算切图或带出导出设置。 */
function requestImageReport() {
  if (isBusy || !selectedId || sliceReport?.imagePage == null) return;
  sliceReport.imageRequest = ++previewSequence;
  sliceReport.imagePending = true;
  drawSliceReport();
  const request = {type:"inspect-images",nodeId:selectedId,requestId:sliceReport.imageRequest,page:sliceReport.imagePage};
  if (sliceReport.imageFilter) request.filter = sliceReport.imageFilter;
  sendPluginMessage(request);
}

/** 切换问题类型从第一页开始，清除筛选时返回此前的全部问题页。 */
function switchImageFilter(filter) {
  const report = sliceReport;
  if (report?.imagePage == null || report.imagePending || isBusy) return;
  if (!report.imageFilter) report.imageAllPage = report.imagePage;
  report.imageFilter = filter;
  report.imagePage = filter ? 0 : report.imageAllPage || 0;
  requestImageReport();
  el("sliceList").focus();
}

function clearImageControls() {
  el("imageCounts").hidden = el("imageScope").hidden = true;
  el("imageCounts").textContent = el("imageMatchCount").textContent = "";
  el("clearImageFilter").disabled = true;
}

function imageCheckError(code) {
  if (code==="limit") return tr("超过 10,000 个可见节点，请选择更小的范围。","Over 10,000 visible nodes. Select a smaller subtree.");
  if (code==="busy") return tr("插件正忙，请稍后刷新。","Plugin busy. Refresh in a moment.");
  if (code==="filter") return tr("无法应用图片筛选，请清除筛选后重试。","Clear the image filter and try again.");
  if (code==="selection") return tr("选区已变化，请重新选择图层。","Selection changed. Select the layer again.");
  return tr("无法检查图片，请刷新重试。","Could not check images. Refresh to try again.");
}

/** 卡片始终显示全选区的问题项数，筛选条另列匹配图层数。 */
function drawImageFilters(data,labels) {
  const filter = sliceReport.imageFilter, requestId = sliceReport.imageRequest;
  clearImageControls();
  if (filter) {
    el("imageScope").hidden = false;
    el("imageMatchCount").textContent = labels[filter]+(data ? " · "+tr("匹配 "+data.matched+" 层",
      data.matched+(data.matched===1 ? " layer" : " layers")) : "");
    el("clearImageFilter").textContent = tr("清除筛选","Clear filter");
    el("clearImageFilter").disabled = sliceReport.imagePending;
  }
  if (!data) return;
  const counts = el("imageCounts");
  counts.hidden = false;
  counts.setAttribute("aria-label",tr("按图片问题筛选图层","Filter layers by image issue"));
  for (const [key,label] of Object.entries(labels)) {
    const selected = filter===key;
    const card = inspectElement("button",label,"small");
    card.type = "button";
    card.disabled = !data[key] && !selected;
    card.title = selected ? tr("清除筛选","Clear filter") : tr("筛选图层","Filter layers");
    card.setAttribute("aria-pressed",String(selected));
    card.setAttribute("aria-controls","sliceList");
    card.setAttribute("aria-label",label+" · "+tr(data[key]+" 项",data[key]+(data[key]===1 ? " issue" : " issues")));
    card.setAttribute("data-warning",String(data[key]>0));
    card.append(inspectElement("strong",String(data[key])));
    card.onclick = ()=>{
      if (!card.disabled && sliceReport?.imageRequest===requestId) switchImageFilter(selected ? undefined : key);
    };
    counts.append(card);
  }
}

function imageIssueLabels() {
  return {
    unassigned:tr("未指定图片","No image set"),
    unresolved:tr("引用无法解析","Unresolved"),
    unreadable:tr("无法读取","Unreadable")
  };
}

/** 按右侧面板顺序显示。筛选只高亮对应类型，同层其他问题仍可查阅。 */
function drawImagePositions(panel,data) {
  const labels = imageIssueLabels();
  for (const entry of data.rows) {
    const row = inspectElement("div","","row detail-row");
    const segment = entry.segment==null ? "" : tr("样式段 "+entry.segment,"Run "+entry.segment)+" · ";
    const field = entry.field==="fills" ? tr("填充","Fill") : tr("描边","Stroke");
    const number = entry.paint==null ? tr(" · 位置未知"," · Position unknown") : " "+entry.paint;
    const matched = entry.reason===sliceReport.imageFilter;
    row.append(inspectElement("span",segment+field+number,"slice-info"),
      inspectElement("span",labels[entry.reason],matched ? "small image-match" : "small"));
    panel.append(row);
  }
  panel.append(inspectElement("div",tr("在右侧面板从上往下数，含隐藏项和非图片项。混排文字按填充样式分段。",
    "Count from the top of the right sidebar, including hidden and non-image paints. Text runs follow fill styles."),"small"));
}

/** 总数按问题项累计，下方按图层合并，同一层可以同时存在填充和描边问题。 */
function drawImageReport(message,list) {
  const filter = sliceReport.imageFilter, summary = el("sliceSummary");
  const mismatch = message?.images && message.images.filter!==filter;
  const data = mismatch ? null : message?.images;
  const labels = imageIssueLabels();
  clearFontModes();
  drawReportPager(data);
  drawImageFilters(data,labels);
  el("sliceFoot").hidden = !(data?.matched ?? data?.affected) && !message?.canRestore;
  el("sliceTitle").textContent = tr("图片引用检查","Image references");
  el("fontNote").textContent = tr("点上方问题数筛选图层。数字按整个选区的可见填充和描边统计，混排文字按填充样式段统计。",
    "Select a count to filter layers. Counts cover all visible fills and strokes in the selection, including text runs by fill style.");
  if (!data) {
    summary.textContent = message ? imageCheckError(mismatch ? "filter" : message.error) : tr("正在检查图片引用…","Checking image references…");
    return;
  }
  summary.textContent = tr("可见图层 "+data.nodes+" · 图片填充 "+data.fills+" · 图片描边 "+data.strokes+" · 不同引用 "+data.unique,
    "Visible layers "+data.nodes+" · Image fills "+data.fills+" · Image strokes "+data.strokes+" · Unique references "+data.unique);
  if (data.affected) summary.textContent += tr(" · 需检查 "+data.affected+" 层"," · Layers to review "+data.affected);
  if (filter && !data.matched) {
    list.append(inspectElement("div",tr("当前没有匹配的图层。清除筛选可查看全部问题。",
      "No layers match this filter. Clear it to see all issues."),"image-state muted"));
    return;
  }
  if (!data.affected) {
    const text = !data.nodes ? tr("选区内没有可见图层。","No visible layers in this selection.") :
      data.fills+data.strokes ? tr("已检查的图片引用均可解析。","All checked image references resolved.") :
      tr("没有可见的图片填充或描边。","No visible image fills or strokes.");
    list.append(inspectElement("div",text,"image-state muted"));
    return;
  }
  data.rows.forEach((row,i)=>{
    const item = inspectElement("div","","slice-entry");
    item.setAttribute("role","listitem");
    const info = inspectElement("div","","slice-info");
    const name = inspectElement("div",row.name || tr("图层名称不可用","Layer name unavailable"),"slice-name clip");
    name.title = name.textContent;
    const path = row.pathUnavailable ? inspectElement("div",tr("路径不可用","Path unavailable"),"small") : slicePath(row,data.rows);
    info.append(name,path);
    for (const field of ["fills","strokes"]) {
      const issues = row[field];
      if (!issues) continue;
      const line = inspectElement("div","","row small image-issue");
      const parts = inspectElement("span","");
      for (const key of Object.keys(labels)) {
        if (!issues[key]) continue;
        if (parts.children.length) parts.append(inspectElement("span"," · "));
        parts.append(inspectElement("span",labels[key]+" × "+issues[key],filter===key ? "image-match" : ""));
      }
      line.append(inspectElement("b",field==="fills" ? tr("填充","Fill") : tr("描边","Stroke")),parts);
      info.append(line);
    }
    const rank = data.start+i+1;
    const actions = previewRowActions(item,i,rank,name.textContent,path,!!row.pathUnavailable);
    item.append(inspectElement("span",String(rank),"font-rank"),info);
    if (!row.pathUnavailable) addLayerDetail(item,info,tr("问题位置","Issue positions"),
      tr("查看图片问题位置","View image issue positions"),i,rank,name.textContent,"image-positions");
    item.append(actions);
    list.append(item);
    sliceReport.entries.push(item);
  });
}
