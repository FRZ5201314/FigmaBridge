/** 外层结果只与启动导出的原稿对应。切换选区后，即使再选回来也不恢复旧提示。 */
function receiveSlowest(job,report) {
  if (job.ignoreSlowest || !job.rootId || !report || report.rootId!==job.rootId ||
      !["reference","slice","replacement","state"].includes(report.kind) ||
      !Number.isSafeInteger(report.index) || report.index<1 || !Number.isSafeInteger(report.ms) || report.ms<0 ||
      !report.owner?.id || !report.owner.name || !Array.isArray(report.parents)) return;
  job.slowest = report;
}

function invalidateSlowest() {
  if (output) {
    output.ignoreSlowest = true;
    output.slowest = null;
  }
  if (lastDelivery?.slowest) {
    lastDelivery.slowest = null;
    lastDelivery.maxRenderMs = 0;
    showSlowest(null);
  }
}

/** 名称和路径来自设计稿，只作为纯文本。独立显示节点号，区分同名和截断后的图层。 */
function showSlowest(report) {
  const box = el("slowest"), path = el("slowPath");
  box.hidden = !report;
  showRenderControls(report);
  if (!report) {
    box.title = path.textContent = el("slowTime").textContent = el("slowKind").textContent =
      el("slowName").textContent = el("slowId").textContent = "";
    return;
  }
  const kinds = {reference:tr("参考图","Reference"),slice:tr("切图","Slice"),
    replacement:tr("替换图","Replacement"),state:tr("状态图","State")};
  const {ms,owner,source,parents,moreParents,index,kind} = report;
  const duration = ms<1000 ? (ms || "<1")+" ms" : elapsedClock(ms);
  el("slowTime").textContent = tr("最慢 ","Slowest ")+duration;
  el("slowKind").textContent = kinds[kind];
  el("slowName").textContent = owner.name;
  el("slowId").textContent = "#"+owner.id;
  const trail = [report.pageName,moreParents ? "…" : "",...parents].filter(Boolean).join(" › ");
  const origin = source ? tr("素材 ","Source ")+source.name+" · #"+source.id : "";
  path.textContent = ["PNG "+index,origin,trail].filter(Boolean).join(" · ");
  box.title = [kinds[kind]+" · PNG "+index+" · "+(ms || "<1")+" ms",
    (trail ? trail+" › " : "")+owner.name+" · #"+owner.id,origin].filter(Boolean).join("\n");
  path.hidden = false;
}

// 语言和窗口切换只重绘按钮。同一份结果保留首次定位前的还原能力。
let resultView = null;
function showRenderControls(report) {
  const controls = el("slowControls"), notice = el("slowNotice");
  controls.hidden = !Number.isSafeInteger(report?.viewId) || !!report.pageName;
  if (controls.hidden) {
    resultView = null;
    notice.textContent = "";
    return;
  }
  if (resultView?.id!==report.viewId) resultView = {id:report.viewId,turn:0};
  const view = resultView, owner = el("slowOwner"), source = el("slowSource"), restore = el("slowRestore");
  owner.textContent = tr("定位原稿","Locate layer");
  source.textContent = tr("定位素材","Locate source");
  restore.textContent = tr("还原视图","Restore view");
  owner.title = source.title = tr("只移动画布，保留原选区。","Move the view without changing your selection.");
  restore.title = tr("恢复第一次定位前的中心和缩放。","Restore the center and zoom from before the first jump.");
  owner.disabled = !!(view.pending || view.stale);
  source.hidden = !report.source;
  source.disabled = owner.disabled || !!view.sourceStale;
  restore.disabled = !!view.pending || !view.canRestore;
  owner.setAttribute("aria-current",String(view.focus==="owner"));
  source.setAttribute("aria-current",String(view.focus==="source"));
  const labels = {
    owner:tr("原稿已变化，请重新导出。","Layer changed. Export again."),
    source:tr("素材已变化，请重新导出。","Source changed. Export again."),
    expired:tr("定位已失效，请重新导出。","Result expired. Export again."),
    busy:tr("插件正忙，请稍后再试。","Plugin busy. Try again shortly."),
    unavailable:tr("无法调整视图，请重试。","Could not move the view. Try again.")
  };
  // 还原成功后仍解释定位为何不可用，避免只留下灰色按钮。
  const error = view.error || view.stale || (view.sourceStale && "source");
  notice.setAttribute("data-error",String(!!error && !view.pending));
  notice.textContent = view.pending ? tr("正在调整视图…","Adjusting view…") :
    error ? labels[error] || labels.unavailable : "";
}

/** 仅发送结果序号和操作意图，定位对象由沙箱内的导出记录决定。 */
function moveRenderView(action) {
  const view = resultView, report = lastDelivery?.slowest;
  if (!view || view.id!==report?.viewId || view.pending || mini || output || preview || inspection) return;
  if (action==="restore" ? !view.canRestore : view.stale || action==="source" && (!report.source || view.sourceStale)) return;
  view.pending = action;
  view.error = null;
  showRenderControls(report);
  sendPluginMessage({type:"render-view",viewId:view.id,turn:++view.turn,action});
}

function receiveRenderView(message) {
  const view = resultView;
  if (!view?.pending || view.id!==message.viewId || view.turn!==message.turn) return;
  view.error = message.error;
  view.canRestore = !!message.canRestore;
  if (!view.error) view.focus = view.pending==="restore" ? null : view.pending;
  if (view.error==="owner" || view.error==="expired") view.stale = view.error;
  if (view.error==="source") view.sourceStale = true;
  if (view.stale || (view.sourceStale && view.focus==="source")) view.focus = null;
  view.pending = null;
  showRenderControls(lastDelivery?.slowest);
}
