// 多选只开放只读预检，单选导出和编辑权限仍由原入口控制。
let multiSelection = null, multiReport = null;
const multiPageSize = 20;

function updatePreviewButton() {
  const button = el("previewExport");
  button.disabled = isBusy || (!selectionOk && (!multiSelection || !!batch));
  button.title = tr("只计算范围，不渲染或下载","Check scope without rendering or downloading");
  button.setAttribute("aria-controls",multiSelection ? "multiReport" : "exportPreview");
  button.setAttribute("aria-expanded",String(!!multiReport || !!preview));
  button.textContent = multiSelection ? tr("多选预检","Check selection") :
    preview ? tr("重新预检","Recheck") : tr("导出预检","Preflight");
}

function updateMultiSelection(message) {
  const next = !message.ok && message.count>1 && Number.isSafeInteger(message.selectionVersion) ?
    {version:message.selectionVersion,count:message.count} : null;
  if (message.invalidateReport || next?.version!==multiSelection?.version || next?.count!==multiSelection?.count)
    closeMultiReport();
  multiSelection = next;
}

function closeMultiReport() {
  if (!multiReport) return;
  multiReport = null;
  el("multiReport").hidden = true;
  el("multiList").textContent = "";
  el("home").hidden = el("actions").hidden = false;
  updatePreviewButton();
}

/** 固定本次的切图设置，面板只提交选区版本和偏移，不指定任意节点或素材。 */
function startMultiReport() {
  if (!multiSelection || isBusy || batch || inspection || sliceReport || mini || scaleInput.reportValidity?.()===false) return;
  const {scale,mode,containerStrategy,backdrop} = exportOptions();
  multiReport = {requestId:++previewSequence,selectionVersion:multiSelection.version,total:multiSelection.count,
    options:{scale,mode,containerStrategy,backdrop},rows:[],page:0,status:"running",
    ok:0,nodes:0,layers:0,references:0,bytes:0};
  el("home").hidden = el("actions").hidden = true;
  el("multiReport").hidden = false;
  el("multiList").scrollTop = 0;
  updatePreviewButton();
  drawMultiReport();
  el("multiBack").focus();
  requestMultiPreview();
}

function requestMultiPreview() {
  const report = multiReport;
  sendPluginMessage({type:"preview-multiple",requestId:report.requestId,selectionVersion:report.selectionVersion,
    offset:report.rows.length,...report.options});
}

/** 每批确认后才请求下一批。停止、返回、切换选区或重新预检后不再接收旧结果。 */
function receiveMultiPreview(message) {
  const report = multiReport;
  if (!report || report.status!=="running" || report.requestId!==message.requestId ||
      report.selectionVersion!==message.selectionVersion || report.rows.length!==message.offset) return;
  const rows = message.rows;
  if (message.error==="selection") {
    closeMultiReport();
    sendPluginMessage({type:"refresh-selection"});
    return;
  }
  if (message.error || !Array.isArray(rows) || !rows.length || message.offset+rows.length>report.total) {
    report.status = message.error==="busy" ? "busy" : "failed";
    drawMultiReport();
    return;
  }
  for (const row of rows) {
    if (!row.skip) {
      report.ok++;
      report.nodes += row.nodes;
      report.layers += row.layers;
      if (row.reference) report.references++;
      report.bytes += row.rgbaBytes;
    }
    report.rows.push(row);
  }
  if (report.rows.length===report.total) report.status = "done";
  // 后续批次只更新汇总，避免重画用户正在阅读的完整页面。
  drawMultiReport(message.offset<(report.page+1)*multiPageSize);
  if (report.status==="running") requestMultiPreview();
}

function multiSkipText(reason) {
  switch (reason) {
    case "unsupported": return tr("仅检查画框、组件和实例","Only frames, components and instances are checked");
    case "duplicate": return tr("已在前面计算","Already counted");
    case "nested": return tr("位于另一个已选画面内","Inside another selected screen");
    case "hidden": return tr("画面或上层已隐藏","Screen or parent is hidden");
    case "node-limit": return tr("超过 10,000 个可见节点","Over 10,000 visible nodes");
    case "noBounds": return tr("无法取得有效尺寸","No usable dimensions");
    case "emptyExport": return tr("当前模式没有可导出的图片","No images in this mode");
    default: return tr("无法估算此项","Could not estimate this item");
  }
}

function multiCounts(nodes,layers,references) {
  return tr(nodes+" 个可见节点 · "+layers+" 张切图 · "+references+" 张参考图",
    "Visible nodes "+nodes+" · Slices "+layers+" · References "+references);
}

function drawMultiRows(report) {
  const list = el("multiList"), start = report.page*multiPageSize;
  list.textContent = "";
  report.rows.slice(start,start+multiPageSize).forEach((row,i)=>{
    const item = inspectElement("div","","row multi-row");
    item.setAttribute("role","listitem");
    const details = inspectElement("div","","slice-info");
    const line = inspectElement("div","","row");
    const name = inspectElement("bdi",row.name || row.nodeType || tr("图层","Layer"),"multi-name grow");
    name.title = name.textContent;
    line.append(name);
    // 同名画面仍可通过本地节点号区分，无需启用可分享的文件 ID。
    if (row.id) {
      const id = inspectElement("span",row.id,"multi-id clip");
      id.title = row.nodeType+" · "+row.id;
      line.append(id);
    }
    details.append(line,inspectElement("div",row.skip ? multiSkipText(row.skip) :
      multiCounts(row.nodes,row.layers,Number(row.reference)),"small"));
    item.append(inspectElement("span",String(start+i+1),"font-rank"),details,
      inspectElement("span",row.skip ? tr("跳过","Skipped") : imageSize(row.rgbaBytes),
        row.skip ? "multi-skip" : "multi-amount"));
    list.append(item);
  });
}

function drawMultiReport(redraw=true) {
  const report = multiReport, count = report.rows.length, running = report.status==="running";
  const pages = Math.max(1,Math.ceil(count/multiPageSize));
  el("multiTitle").textContent = tr("多选预检","Selection preflight");
  el("multiBack").textContent = tr("返回","Back");
  el("multiAction").textContent = running ? tr("停止","Stop") : tr("重新预检","Recheck");
  el("multiMode").textContent = report.options.scale+"× · "+t("mode."+report.options.mode);
  el("multiOkLabel").textContent = tr("已估算","Estimated");
  el("multiSkipLabel").textContent = tr("已跳过","Skipped");
  el("multiSizeLabel").textContent = tr("未压缩 RGBA","Raw RGBA");
  el("multiOk").textContent = String(report.ok);
  el("multiSkip").textContent = String(count-report.ok);
  el("multiSize").textContent = report.ok ? imageSize(report.bytes) : "—";
  el("multiSummary").textContent = multiCounts(report.nodes,report.layers,report.references);
  el("multiProgress").max = report.total;
  el("multiProgress").value = count;
  const states = {running:tr("正在预检","Checking"),done:tr("预检完成","Complete"),
    stopped:tr("已停止","Stopped"),busy:tr("插件正忙，请稍后重试","Plugin busy. Try again shortly."),
    failed:tr("预检中断，请重试","Preflight interrupted. Retry.")};
  el("multiStatus").textContent = states[report.status]+" · "+count+" / "+report.total;
  el("multiStatus").setAttribute("data-error",String(["busy","failed"].includes(report.status)));
  el("multiNote").textContent = tr("仅汇总已估算的画面。返回可调整导出设置。预检不会渲染或下载。",
    "Totals include estimated screens only. Go back to change settings. No rendering or downloads.");
  el("multiPager").hidden = pages===1;
  el("multiPrev").textContent = tr("上一页","Previous");
  el("multiNext").textContent = tr("下一页","Next");
  el("multiPrev").disabled = report.page===0;
  el("multiNext").disabled = report.page+1>=pages;
  el("multiPage").textContent = (report.page+1)+" / "+pages;
  if (redraw) drawMultiRows(report);
}

function turnMultiPage(delta) {
  if (!multiReport || el(delta<0 ? "multiPrev" : "multiNext").disabled) return;
  multiReport.page += delta;
  drawMultiReport();
  el("multiList").scrollTop = 0;
  el("multiList").focus();
}

el("multiPrev").onclick = ()=>turnMultiPage(-1);
el("multiNext").onclick = ()=>turnMultiPage(1);
el("multiAction").onclick = ()=>{
  if (multiReport?.status==="running") {
    multiReport.status = "stopped";
    drawMultiReport();
  } else if (multiReport) startMultiReport();
};
el("multiBack").onclick = ()=>{closeMultiReport();el("previewExport").focus();};
el("multiReport").onkeydown = event=>{if (event.key==="Escape") el("multiBack").onclick();};
