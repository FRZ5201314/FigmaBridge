// 保留旧定位符算法，避免重命名或迁移使 ID 失效。
function idTag(value) {
  var alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  var a = 2166136261, b = 5381, text = "";
  for (var i = 0; i < value.length; i++) {
    a = Math.imul(a ^ value.charCodeAt(i), 16777619);
    b = Math.imul(b, 33) ^ value.charCodeAt(i);
  }
  for (var j = 0; j < 4; j++) {
    text += alphabet[(a >>> (j * 5 + 6)) & 31];
  }
  for (var k = 0; k < 4; k++) text += alphabet[(b >>> (k * 5)) & 31];
  return text;
}

// 不把文件名、页面名、配对信息或会话号放进可分享的定位符。
function sourceId(key, kind, id) {
  if (!key || key === "figma-local-file") return "";
  var tag = idTag(key);
  var prefix = "F2U-" + kind + "-" + tag.slice(0, 4) + "-" + tag.slice(4);
  if (kind === "F") return prefix;
  if (!/^I?\d+:\d+(;\d+:\d+)*$/.test(id)) return "";
  var body = prefix + "-" + id.replace(/:/g, "A").replace(/;/g, "B");
  return body + "-" + idTag(body).slice(0, 3);
}

function nativeKey() {
  try { return figma.fileKey || ""; } catch (error) { return ""; }
}

function getFileKey() {
  try {
    var local = figma.root.getPluginData && figma.root.getPluginData(DOCUMENT_KEY);
    if (/^f2u-[a-f0-9]{32}$/.test(local)) return local;
  } catch (error) { /* 不影响无权限的手动导出 */ }
  return nativeKey() || "figma-local-file";
}

function owningPage(node) {
  while (node && node.type !== "PAGE") node = node.parent;
  return node;
}

/** Figma 可能保留已脱离页面的主组件。按旧 ID 能取到对象不代表它仍属于当前文件。 */
function documentPage(node) {
  if (!node || node.removed) return null;
  var page=owningPage(node);
  return page && figma.root.children.some(function (p) {return p.id===page.id;}) ? page : null;
}

// 仅从明确的 UI 操作进入，不允许智能体修改文档身份。
function enableIdentity(previous) {
  var key = getFileKey();
  if (manualBusy || agentBusy || previous !== key || (nativeKey() && key === nativeKey())) {
    throw new Error("Refresh the file and retry when idle.");
  }
  var seed = "";
  for (var i = 0; i < 32; i++) seed += Math.floor(Math.random() * 16).toString(16);
  figma.root.setPluginData(DOCUMENT_KEY, "f2u-" + seed);
  if (getFileKey() !== "f2u-" + seed) throw new Error("Cannot save the file ID.");
}

async function resolveSource(ref) {
  var key = getFileKey();
  if (!ref.id || ref.id !== sourceId(key, ref.kind, ref.nativeId)) throw new Error("File identity changed.");
  var data = { sourceId: ref.id, fileKey: key, fileName: figma.root.name, kind: ref.kind };
  if (ref.kind === "F") return data;
  var page;
  if (ref.kind === "P") {
    page = figma.root.children.find(function (p) { return p.id === ref.nativeId; });
  } else {
    var node = await figma.getNodeByIdAsync(ref.nativeId);
    if (!node || node.removed || node.type === "PAGE") throw new Error("Node expired. Copy the ID again.");
    page = documentPage(node);
    data.nodeId = node.id;
    data.name = node.name;
    data.nodeType = node.type;
    data.canExportScreen = isScreenNode(node);
  }
  if (!page || key !== getFileKey()) throw new Error("Page expired. Copy the ID again.");
  data.pageId = page.id;
  data.pageName = page.name;
  return data;
}

function safeFileName(value) {
  return String(value || "empty").replace(/[^a-zA-Z0-9_.-]/g, "_");
}

function clampNumber(value, fallback, min, max) {
  var parsed = Number(value);
  if (!isFinite(parsed)) {
    parsed = fallback;
  }

  return Math.max(min, Math.min(max, parsed));
}

function contains(values, value) {
  for (var i = 0; i < values.length; i++) {
    if (values[i] === value) {
      return true;
    }
  }

  return false;
}

function postProgress(message, value, job) {
  figma.ui.postMessage({
    type: job && job.agent ? "agent-progress" : "progress",
    requestId: job && job.requestId,
    assets: job && job.assets,
    pngBytes: job && job.pngBytes,
    message: message,
    value: value
  });
}

function bytesToBase64(bytes) {
  // 大图优先由宿主编码，避免在沙箱逐字符拼接。旧环境仍可使用下面的实现。
  if (typeof figma.base64Encode === "function") return figma.base64Encode(bytes);
  var alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  // 无原生编码器时按小块合并字符，避免为整张图保留逐字符拼接的中间字符串。
  var blocks = [], chars = [];
  var i;
  for (i = 0; i + 2 < bytes.length; i += 3) {
    var n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    chars.push(alphabet[(n >> 18) & 63],alphabet[(n >> 12) & 63],alphabet[(n >> 6) & 63],alphabet[n & 63]);
    if (chars.length===8192) {
      blocks.push(chars.join(""));
      chars.length=0;
    }
  }

  if (i < bytes.length) {
    var remaining = bytes.length - i;
    var value = bytes[i] << 16;
    if (remaining === 2) {
      value |= bytes[i + 1] << 8;
    }

    chars.push(alphabet[(value >> 18) & 63],alphabet[(value >> 12) & 63],
      remaining === 2 ? alphabet[(value >> 6) & 63] : "=","=");
  }

  if (chars.length) blocks.push(chars.join(""));
  return blocks.join("");
}
