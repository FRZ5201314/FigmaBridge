let layerDetailSequence = 0;

function closeLayerDetail() {
  const detail = sliceReport?.detail;
  if (!detail) return;
  detail.toggle.setAttribute("aria-expanded","false");
  detail.panel.hidden = true;
  detail.panel.textContent = "";
  sliceReport.detail = null;
}

/** 字体与图片共用单行展开和翻页。每次重开都重新核对，不缓存旧结果。 */
function addLayerDetail(item,line,label,title,index,rank,name,type) {
  const toggle = inspectElement("button",label,"detail-toggle");
  const panel = inspectElement("div","","detail-panel");
  const detail = {item,index,panel,toggle,type};
  item.className += " detail-entry";
  toggle.type = "button";
  panel.hidden = true;
  panel.id = type+"-"+index;
  panel.setAttribute("aria-live","polite");
  toggle.setAttribute("aria-expanded","false");
  toggle.setAttribute("aria-controls",panel.id);
  toggle.title = title;
  toggle.setAttribute("aria-label",title+" "+rank+" · "+name);
  toggle.onclick = ()=>{
    if (sliceReport?.entries[index]!==item) return;
    const collapsing = sliceReport.detail===detail;
    closeLayerDetail();
    if (collapsing) return;
    sliceReport.detail = detail;
    toggle.setAttribute("aria-expanded","true");
    panel.hidden = false;
    requestLayerDetail(detail,0);
  };
  line.append(toggle);
  item.append(panel);
}

function requestLayerDetail(detail,page) {
  detail.detailId = ++layerDetailSequence;
  detail.panel.textContent = detail.type==="image-positions" ? tr("正在核对位置…","Checking positions…") :
    tr("正在核对字体…","Checking fonts…");
  sendPluginMessage({type:"inspect-"+detail.type,requestId:activeReportId(),nodeId:selectedId,
    index:detail.index,detailId:detail.detailId,page});
}

/** 按当前列表、行和点击序号接收一次回执。换页及收起后旧按钮失效。 */
function receiveLayerDetail(message) {
  const detail = sliceReport?.detail;
  if (!detail || !detail.detailId || detail.type!==message.type || activeReportId()!==message.requestId ||
      selectedId!==message.nodeId || detail.index!==message.index || detail.detailId!==message.detailId) return;
  const {panel,item,toggle} = detail, images = detail.type==="image-positions";
  const data = images ? message.positions : message.usage;
  detail.detailId = null;
  if (!data || message.error) {
    if (message.error==="busy") panel.textContent = tr("插件正忙，请稍后重新展开。","Plugin busy. Reopen in a moment.");
    else if (images) panel.textContent = message.error==="stale" ? imageChangedMessage() :
      tr("无法读取问题位置，请刷新后重试。","Could not read issue positions. Refresh and try again.");
    else panel.textContent = message.error==="stale" ? tr("图层已变化，请刷新字体检查。","Layer changed. Refresh the font check.") :
      tr("无法读取此层使用的字体，请刷新后重试。","Could not read fonts. Refresh and try again.");
  } else {
    panel.textContent = "";
    const header = inspectElement("div","","row");
    const title = images ? tr("本层 "+data.count+" 处问题",data.count+(data.count===1 ? " issue" : " issues")+" on this layer") :
      tr("使用了 "+data.count+" 种字体",data.count+(data.count===1 ? " font used" : " fonts used"));
    header.append(inspectElement("strong",title,"grow"));
    if (data.pages>1) {
      const pageButton = (label,delta)=>{
        const button = inspectElement("button",label,"flat");
        button.type = "button";
        button.disabled = data.page+delta<0 || data.page+delta>=data.pages;
        button.onclick = ()=>{
          if (button.disabled || sliceReport?.detail!==detail || layerDetailSequence!==message.detailId) return;
          toggle.focus();
          requestLayerDetail(detail,data.page+delta);
        };
        return button;
      };
      header.append(pageButton(tr("上一页","Previous"),-1),inspectElement("span",(data.page+1)+" / "+data.pages),
        pageButton(tr("下一页","Next"),1));
    }
    panel.append(header);
    if (images) drawImagePositions(panel,data);
    else drawMixedFonts(panel,data);
  }
  item.scrollIntoView?.({block:"nearest"});
}
