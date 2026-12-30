// PLUGIN_VERSION 由构建脚本注入，设计包协议独立编号。
var DEFAULT_SCALE = 1;
var MAX_SCALE = 4;
var currentLanguage = "en";
// 原生渲染和副本清理结束前保持互斥，取消不能提前释放渲染槽。
var agentBusy = false;
var renderJob = null;
var manualBusy = false;
var PAIRING_KEY = "figmabridge.bridge";
var DOCUMENT_KEY = "f2uDocumentV1";
var STRINGS = {
  en: {
    selectOne: "Select a Frame / Component / Instance.",
    selectExport: "Select a Frame / Component / Instance to export.",
    noBounds: "The selected node has no usable size and cannot be exported.",
    frameReferenceScope: "A frame-bounds reference requires a frame, a reference image and no excluded backgrounds.",
    frameReferenceSize: "The reference image does not match the frame bounds. Check the frame size and scale.",
    exportingReference: "Exporting the full reference image...",
    exportingSlice: "Exporting slice {0}/{1}...",
    generatingPackage: "Generating offline package...",
    exportCancelled: "Export cancelled. No package delivered.",
    imageTransferFailed: "Image transfer failed. Please retry the export.",
    rowTransferFailed: "Metadata transfer failed. Please retry the export.",
    cleanupFailed: "Temporary layer cleanup unconfirmed. Check IDs {0} before retrying.",
    exportOversize: "Encoded PNGs exceed the transfer limit. Reduce scope or scale.",
    emptyExport: "No exportable layers.",
    previewBusy: "The plugin is busy. Try again after the current task.",
    unsupportedPng: "This node does not support PNG export: {0}",
    unknown: "Unknown"
  },
  zh: {
    selectOne: "请选择一个 Frame / Component / Instance。",
    selectExport: "请选择一个要导出的 Frame / Component / Instance。",
    noBounds: "所选节点没有可用尺寸，无法导出。",
    frameReferenceScope: "画框内参考图仅适用于画框，需要包含参考图且不排除背景。",
    frameReferenceSize: "参考图尺寸与画框不符，请检查画框尺寸和导出倍率。",
    exportingReference: "正在导出整张参考图...",
    exportingSlice: "正在导出切图 {0}/{1}...",
    generatingPackage: "正在生成离线包...",
    exportCancelled: "导出已取消，未交付设计包。",
    imageTransferFailed: "面板接收图片失败，请重新导出。",
    rowTransferFailed: "面板接收清单失败，请重新导出。",
    cleanupFailed: "未确认临时图层已删除，请先核对图层 ID {0} 再重试。",
    exportOversize: "图片编码后已超过传输上限，请缩小范围或倍率。",
    emptyExport: "没有可导出的图层。",
    previewBusy: "插件正忙，请在当前任务结束后重试。",
    unsupportedPng: "节点不支持导出 PNG：{0}",
    unknown: "未知"
  }
};

function t(key) {
  var table = STRINGS[currentLanguage] || STRINGS.en;
  return table[key] || STRINGS.en[key] || key;
}

function tf(key, first, second) {
  return t(key).replace("{0}", String(first)).replace("{1}", String(second));
}

figma.showUI(__html__, {
  width: 420,
  height: 680,
  themeColors: true
});

postFileInfo();
postSelection();
figma.on("selectionchange", function () { clearEditAccess(); postSelection(true); });
figma.on("currentpagechange", function () {
  if (activeExport) cancelExportJob(activeExport);
  clearEditAccess();
  postFileInfo();
  postSelection(true);
});

figma.ui.onmessage = function (message) {
  if (!message) {
    return;
  }

  if (message.type === "preview-export") {
    previewSelectedExport(message);
    return;
  }
  if (message.type === "preview-multiple") {
    previewMultiple(message);
    return;
  }
  if (message.type === "render-view") {
    handleRenderView(message);
    return;
  }
  if (message.type === "inspect-mixed-fonts") {
    return inspectMixedFonts(message);
  }
  if (message.type === "inspect-images") {
    inspectImages(message);
    return;
  }
  if (message.type === "inspect-image-positions") {
    inspectImagePositions(message);
    return;
  }
  if (message.type === "focus-image" || message.type === "copy-image-id" ||
      message.type === "restore-images" || message.type === "close-images") {
    handleSliceView(message,"image");
    return;
  }
  if (message.type === "focus-font" || message.type === "copy-font-id" ||
      message.type === "restore-fonts" || message.type === "close-fonts") {
    handleSliceView(message,"font");
    return;
  }
  if (message.type === "focus-slice" || message.type === "copy-slice-id" ||
      message.type === "restore-slices" || message.type === "close-slices") {
    handleSliceView(message,"slice");
    return;
  }
  if (message.type === "inspect-selection") {
    inspectSelection(message);
    return;
  }
  if (message.type === "close-inspection") {
    resetInspection();
    return;
  }
  if (message.type === "inspect-modes") {
    inspectModes(message);
    return;
  }
  if (message.type === "continue-export" || message.type === "accept-images" || message.type === "accept-rows") {
    resumeExport(message);
    return;
  }
  if (message.type === "cancel-export") {
    stopExport(message.requestId,message.agent === true);
    return;
  }
  if (message.type === "allow-export") {
    exportAllowed = message.enabled === true;
    if (!exportAllowed && activeExport && activeExport.agent) cancelExportJob(activeExport);
    publishAccess();
    return;
  }
  if (message.type === "allow-edit") {
    setEditAccess(message.enabled === true);
    return;
  }
  if (message.type === "review-batch") {
    reviewBatch(message);
    return;
  }
  if (message.type === "review-create") {
    reviewCreation(message);
    return;
  }
  if (message.type === "review-adjust") {
    reviewAdjustment(message);
    return;
  }
  if (message.type === "reset-access") {
    exportAllowed = false;
    if (activeExport && activeExport.agent) cancelExportJob(activeExport);
    clearEditAccess();
    return;
  }
  // 等 UI 注册消息回调后再读配置；沙箱 iframe 可能没有 localStorage 权限。
  if (message.type === "load-pairing") {
    loadPairing();
    loadPreferences();
    return;
  }
  if (message.type === "id-enable") {
    try { enableIdentity(message.previous); }
    catch (error) { figma.ui.postMessage({type:"id-error", message:String(error)}); return; }
    postFileInfo();
    postSelection();
    return;
  }
  if (message.type === "mini") {
    figma.ui.resize(message.active ? 320 : 420, message.active ? 112 : 680);
    return;
  }
  if (message.type === "save-preferences") {
    if (figma.clientStorage) figma.clientStorage.setAsync("f2u.pages.v1", message.value)
      .catch(function () { figma.ui.postMessage({type:"id-storage-error"}); });
    return;
  }

  if (message.type === "save-pairing") {
    if (figma.clientStorage && message.token && message.port >= 1 && message.port <= 65535) {
      figma.clientStorage.setAsync(PAIRING_KEY, { port: message.port, token: message.token })
        .catch(function () { figma.ui.postMessage({ type: "pairing-not-saved" }); });
    }
    return;
  }

  if (message.type === "set-language") {
    currentLanguage = message.language === "zh" ? "zh" : "en";
    postFileInfo();
    postSelection();
    return;
  }

  if (message.type === "refresh-selection") {
    postFileInfo();
    postSelection();
    return;
  }

  if (message.type === "agent-command") {
    handleAgentCommand(message.requestId, message.command);
    return;
  }

  if (message.type !== "export-package") {
    return;
  }

  if (manualBusy || agentBusy) {
    figma.ui.postMessage({
      type: "error",
      requestId:message.requestId,
      message: "Another export is already running."
    });
    return;
  }

  manualBusy = true;
  var job = beginExport(message.requestId,false,0,message);
  exportSelectedNode(message,job)
    .then(async function (result) {
      if (job.rowBatches) await sendExportRows(job,result);
      checkExport(job);
      figma.ui.postMessage({type:"done",requestId:job.requestId,package:result,imageBytes:job.sentBytes,
        slowest:slowestRenderReport(job)});
    })
    .catch(function (error) {
      figma.ui.postMessage({
        type: "error",
        requestId:job.requestId,
        cancelled:job.cancelled,
        slowest:job.cancelled && !(error && error.cleanupIds) ? slowestRenderReport(job) : undefined,
        cleanupIds:error && error.cleanupIds,
        message: error && error.message ? error.message : String(error)
      });
    })
    .finally(function () {
      activeExport = null;
      manualBusy = false;
    });
};

async function loadPreferences() {
  // 即使偏好读取失败也通知 UI 完成初始化，避免窗口一直等待。
  var value;
  try {
    if (figma.clientStorage) value = await figma.clientStorage.getAsync("f2u.pages.v1");
  } catch (error) { figma.ui.postMessage({type:"id-storage-error"}); }
  figma.ui.postMessage({type:"preferences", value:value || {}});
}

async function loadPairing() {
  var saved;
  try {
    saved = figma.clientStorage && await figma.clientStorage.getAsync(PAIRING_KEY);
  } catch (error) {
    // 本地存储失效也应允许手动配对和离线导出。
  }
  figma.ui.postMessage({ type: "pairing-loaded", pluginVersion: PLUGIN_VERSION, saved: saved || null });
}

function postFileInfo() {
  var index = agentListPages();
  figma.ui.postMessage({
    type: "file-info",
    index: index,
    canRotate: index.fileKey !== nativeKey(),
    fileKey: index.fileKey,
    fileName: figma.root.name || "",
    pluginVersion: PLUGIN_VERSION
  });
}

function postSelection(invalidateReport) {
  if (invalidateReport) {
    sliceView = null;
    renderView = null;
    if (activeExport) activeExport.viewInvalid = true;
    resetInspection();
  }
  var selection = figma.currentPage.selection;
  var key = getFileKey();
  var selectionVersion = rememberMultiSelection(selection,invalidateReport);
  figma.ui.postMessage({type:"node-ids", ids:(selection || []).map(function (node) {
    return sourceId(key,"N",node.id);
  }).filter(Boolean)});
  if (!selection || selection.length !== 1) {
    figma.ui.postMessage({
      type: "selection",
      ok: false,
      invalidateReport:!!invalidateReport,
      count: selection ? selection.length : 0,
      selectionVersion: selectionVersion,
      message: t("selectOne")
    });
    return;
  }

  var node = selection[0];
  figma.ui.postMessage({
    type: "selection",
    ok: true,
    invalidateReport:!!invalidateReport,
    id: node.id,
    name: node.name,
    nodeType: node.type
  });
}
