// 手动和智能体共用一个渲染槽。取消消息必须同时匹配来源与任务号。
var activeExport = null;
var IMAGE_BATCH_BYTES = 1024 * 1024;
// 大图单段 384 KiB 原始字节对应 512 KiB 编码。小图仍按整批 1 MiB 合并。
var IMAGE_SEGMENT_CHARS = 512 * 1024;
/** 只读取面板明确声明的能力，旧面板仍可接收整包。 */
function beginExport(requestId,agent,maxBytes,panel) {
  // 重试也要废弃上次定位，不能把新任务的视图还原到旧任务的位置。
  renderView = null;
  panel = panel || {};
  var timed = typeof setTimeout === "function" && typeof clearTimeout === "function";
  activeExport = {requestId:requestId,agent:agent,cancelled:false,assets:0,pngBytes:0,
    encodedBytes:0,maxBytes:agent && maxBytes > 0 ? maxBytes : 0,lastProgress:0,lastYield:Date.now(),
    recentImages:[],panelReady:panel.panelReady === true,turn:0,
    renderTiming:timed && panel.renderTiming === true,waitSequence:0,
    imageBatches:timed && panel.imageBatches === true,
    rowBatches:timed && panel.rowBatches === true};
  return activeExport;
}

function stopExport(requestId,agent) {
  if (!activeExport || activeExport.agent !== agent || !requestId || activeExport.requestId !== requestId)
    return false;
  cancelExportJob(activeExport);
  return true;
}

function cancelExportJob(job) {
  job.cancelled = true;
  // 原生调用无法撤回，提前显示等待状态，仍由原调用返回后完成清理。
  if (job.wait) showRenderWait(job,job.wait);
  if (job.resume) job.resume();
}

/** 任务号、来源和批次都要对应，过期的面板回应不能唤醒后续任务。 */
function resumeExport(message) {
  var job = activeExport;
  if (job && job.resume && job.requestId === message.requestId && job.agent === message.agent &&
      job.turn === message.turn && job.replyType === message.type) job.resume(message);
}

function checkExport(job) {
  if (job && job.cancelled) throw new Error(t("exportCancelled"));
}

/** 连续完成的 Promise 可能让面板消息一直排队，批次之间把执行权交还给宿主。 */
async function yieldExport(job,data,rows,encoding) {
  checkExport(job);
  if (typeof setTimeout === "function") await new Promise(function (resolve,reject) {
    if (!data && !rows && !job.panelReady) {
      setTimeout(resolve,0);
      return;
    }
    // 普通进度超时可以退回定时器。清单和图片都必须收到对应的累计数量。
    function resume(reply) {
      clearTimeout(timer);
      job.resume = null;
      if (rows && !job.cancelled && (!reply || reply.field!==rows.field || reply.received!==rows.offset+rows.count)) {
        reject(new Error(t("rowTransferFailed")));
        return;
      }
      if (data && !job.cancelled && (!reply || reply.received !== job.sentBytes + data.length)) {
        reject(new Error(t("imageTransferFailed")));
        return;
      }
      resolve();
    }
    var timer = setTimeout(function () {
      if (job.resume !== resume) return;
      job.panelReady = false;
      resume();
    },data || rows ? 10000 : 250);
    job.resume = resume;
    job.replyType = rows ? "accept-rows" : data ? "accept-images" : "continue-export";
    try {
      var message = {type:rows ? "export-rows" : data ? "export-images" : "export-checkpoint",
        requestId:job.requestId,agent:job.agent,turn:++job.turn};
      if (rows) Object.assign(message,rows);
      if (data) {
        message.offset = job.sentBytes;
        message.data = data;
        if (encoding) message.encoding = encoding;
      }
      figma.ui.postMessage(message);
    } catch (error) {
      clearTimeout(timer);
      job.resume = null;
      throw error;
    }
  });
  checkExport(job);
  job.lastYield = Date.now();
}

/** 仅在完整校验后分批序列化。发送完的数组在最终消息中只保留行数。 */
async function sendExportRows(job,pkg) {
  // 签名与引用已经验证，组包期间无需继续持有重复图标和已发送的资源集合。
  job.sentImages=null;
  job.recentImages.length=0;
  for (var i=0;i<exportRowFields.length;i++) {
    var field=exportRowFields[i], slot=exportRowField(pkg,field);
    var items=slot.owner && slot.owner[slot.key];
    if (!Array.isArray(items) || items.length < exportRowBatch) continue;
    var step=exportRowBatch;
    for (var offset=0;offset<items.length;) {
      // 包含长文字或样式的行按实际序列化长度缩批，单行不做截断。
      var count=Math.min(step,items.length-offset);
      var json=JSON.stringify(items.slice(offset,offset+count));
      while (json.length>256*1024 && count>1) {
        count=Math.max(1,Math.floor(count/2));
        json=JSON.stringify(items.slice(offset,offset+count));
      }
      await yieldExport(job,null,{field:field,offset:offset,count:count,json:json});
      offset+=count;
      step=json.length<128*1024 ? Math.min(exportRowBatch,count*2) : count;
    }
    slot.owner[slot.key]=items.length;
  }
}

/** 小图不额外创建 Promise。大图只登记一次长度，原始字节仅传给当前发送任务。 */
function addExportAsset(assets,path,bytes,job) {
  var large = job && job.imageBatches && bytes.length > IMAGE_BATCH_BYTES / 4 * 3;
  var data = large ? reserveExportAsset(bytes,job) : encodeExportAsset(bytes,job);
  assets.push({path:path,mimeType:"image/png",dataBase64:data});
  if (job && job.imageBatches && job.encodedBytes - (job.sentBytes || 0) >= IMAGE_BATCH_BYTES)
    return sendExportImages(job,assets,false,large ? bytes : null);
}

/** 每次只允许一批图片等待面板确认。单图也可跨批，结束后仅传原位长度和元数据。 */
async function sendExportImages(job,assets,final,largeBytes) {
  if (!job.sentImages) {
    job.sentImages = new Set();
    job.sentBytes = 0;
  }
  // 一张图可能跨过分界。余量留给下次，避免大批后紧跟一个很小的往返。
  var batch = job.imageTail || "";
  job.imageTail = "";
  for (var i = job.sentImages.size; i < assets.length; i++) {
    var asset = assets[i], data = asset.dataBase64;
    var large = largeBytes && i===assets.length-1;
    var length = large ? data : data.length;
    if (!length || length % 4) throw new Error("Invalid design: PNG asset");
    var step = large ? Math.min(IMAGE_SEGMENT_CHARS,IMAGE_BATCH_BYTES) : IMAGE_BATCH_BYTES;
    for (var start = 0; start < length; start += step) {
      // 固定从本图起点按三字节对齐，只有末段允许补位。上一张图的余量只影响传输边界。
      var end = Math.min(length,start+step);
      var part = large ? bytesToBase64(largeBytes.subarray(start/4*3,end/4*3)) : data;
      if (part.length !== end-start || (!start && !isDesignPng({dataBase64:part})))
        throw new Error("Invalid design: PNG asset");
      // 之前的小图可能已经占了半批以上，先填满原批，再按大图段大小逐段确认。
      var limit = batch.length < step ? step : IMAGE_BATCH_BYTES;
      var room = limit-batch.length;
      if (part.length < room) {
        batch += part;
        continue;
      }
      var encoding = large && {index:job.assets,bytes:Math.min(end/4*3,largeBytes.length),total:largeBytes.length};
      await yieldExport(job,batch + part.slice(0,room),null,encoding);
      job.sentBytes += limit;
      batch = part.slice(room);
    }
    asset.dataBase64 = length;
    job.sentImages.add(asset);
    if (large) job.lastProgress = 0;
  }
  if (batch && final) {
    await yieldExport(job,batch);
    job.sentBytes += batch.length;
  } else job.imageTail = batch;
}

// 每 16 项检查耗时。面板能回应时最多连续处理 256 项，极快的小图也有机会中止。
function needsExportYield(job,index) {
  return job && index > 0 && index % 16 === 0 &&
    ((job.panelReady && index % 256 === 0) || Date.now() - job.lastYield >= 32);
}

/** 原生渲染返回后先检查取消和传输下限，避免在已超限时继续分配大字符串。 */
function reserveExportAsset(bytes,job) {
  checkExport(job);
  var length = Math.ceil(bytes.length/3)*4;
  if (job) {
    job.encodedBytes += length;
    if (job.maxBytes && job.encodedBytes > job.maxBytes) throw new Error(t("exportOversize"));
    job.assets++;
    job.pngBytes += bytes.length;
  }
  return length;
}

function encodeExportAsset(bytes,job) {
  reserveExportAsset(bytes,job);
  var encoded = bytesToBase64(bytes);
  // 一组图标可能在列表中反复出现。只复用同次导出中内容完全相同的字符串，
  // 不跳过渲染、不复用原生缓冲区，每条路径仍单独计入上传额度。
  if (job && encoded.length <= 256 * 1024) {
    var recent = job.recentImages, match = recent.indexOf(encoded);
    if (match >= 0) return recent[match];
    if (recent.length === 8) recent.shift();
    recent.push(encoded);
  }
  return encoded;
}

function selectedExportRoot(options) {
  var selection = figma.currentPage.selection;
  if (!selection || selection.length !== 1 || (options.nodeId && options.nodeId !== selection[0].id)) {
    throw new Error(t("selectExport"));
  }

  return selection[0];
}

async function exportSelectedNode(options,job) {
  return exportRootNode(selectedExportRoot(options), options, postProgress,job);
}

// 手动导出与 Agent 导出共用同一条导出链路，区别只在进度回调。
async function exportRootNode(root, options, progress,job) {
  if (typeof progress !== "function") {
    progress = postProgress;
  }

  function report(message,value) {
    checkExport(job);
    // 密集小图仅上报最新进度，首张和组包阶段一定上报。
    var time = Date.now();
    if (job && value < 0.95 && job.assets !== 1 && job.lastProgress && time-job.lastProgress < 80) return;
    if (job) job.lastProgress = time;
    progress(message,value,job);
  }
  checkExport(job);
  var scope = exportScope(root,options);
  var rootBounds = scope.rootBounds, scale = scope.scale, mode = scope.mode;
  var containerStrategy = scope.strategy;
  var now = new Date().toISOString();
  var assets = [];
  var sending;
  var componentCache = new Map();
  var layers = [];
  var referencePngSize = null;
  var referenceExportInfo = null;
  var recipe = options.recipe ? await prepareRecipe(root, options.recipe, mode, options.bakeBackgroundThrough,job) : null;
  checkExport(job);

  if (mode !== "noReference") {
    report(t("exportingReference"), 0.1);
    setRenderTarget(job,root,"reference",root);
    // 用原节点的画框范围渲染，避免搬动副本改变背景模糊采样。
    var referenceBytes = recipe && recipe.exclude.length
      ? await exportNodePngWithHiddenDescendants(root, recipe.exclude, scale, false, true)
      : await exportNodePng(root,scale,scope.frameReference);
    checkExport(job);
    referencePngSize = readPngSize(referenceBytes);
    if (scope.frameReference && (!referencePngSize ||
        Math.abs(referencePngSize.width-rootBounds.width*scale)>=1 ||
        Math.abs(referencePngSize.height-rootBounds.height*scale)>=1)) throw estimateError("frameReferenceSize");
    referenceExportInfo = scope.frameReference ? {bounds:rootBounds,exact:true}
      : resolveExportBounds(root, {}, referencePngSize, scale);
    sending = addExportAsset(assets,"reference.png",referenceBytes,job);
    referenceBytes = null;
    if (sending) await sending;
  }

  var plan = planExportSlices(root,scope,options,recipe);
  var nodes = plan.nodes, composite = plan.composite, capture = plan.capture;
  var separateOpacity = false;

  for (var i = 0; i < nodes.length; i++) {
    var node = nodes[i];
    var rule = recipe && recipe.rules[node.id];
    var bounds = getSliceBounds(node);
    if (!bounds) {
      continue;
    }

    report(tf("exportingSlice", i + 1, nodes.length), 0.25 + 0.65 * i / nodes.length);
    // 首张完成后先通知面板，再处理停止消息，避免抢先启动下一次无法撤回的原生渲染。
    if ((job && scope.count >= 64 && i === (mode === "noReference" ? 1 : 0)) || needsExportYield(job,i))
      await yieldExport(job);
    var hiddenDescendantPaths = sliceHiddenPaths(plan,node,rule);
    // 原位置直接渲染才能带上父容器外的背景。分离模式仍保留实时模糊所需参数。
    var hiddenIds = collectHiddenNodeIds(node, hiddenDescendantPaths);
    var hasBackgroundBlur = node !== root && !!findBackgroundBlurNode(node, hiddenIds);
    var captureBlur = hasBackgroundBlur && capture && !hiddenDescendantPaths.length &&
      !(rule && (rule.source || rule.config.role === "scroll"));
    var separateBlur = hasBackgroundBlur && !captureBlur;
    // 背景与前景分开输出时，根透明度在接收端统一应用一次。整根图保持原有像素。
    var cloneInfo = { separateOpacity: node === root && hiddenDescendantPaths.length > 0 &&
      nodes.length > 1 && root.opacity < 1 };
    if (cloneInfo.separateOpacity) separateOpacity = true;
    var path = plan.paths.get(node.id);
    var ownFill = path && path[path.length-1] === node.id;
    // 自身底色属于组内第一层，混合和透明度只对完成后的整个组生效。
    if (ownFill) cloneInfo.separateOpacity = true;
    if (scope.independent && node !== root && node.isMask) cloneInfo.maskType = node.maskType;
    // 只中和独立切图最外层的混合，子层互相作用和画笔设置保留在 PNG 内。
    cloneInfo.blendMode = node !== root && !captureBlur && !node.isMask && !rule &&
      layerBlendModes.indexOf(node.blendMode) >= 0 ? node.blendMode : "";
    // 在建立副本、替换素材或像素对齐之前锁定原稿图层。回退到原节点时沿用同一用途。
    setRenderTarget(job,root,rule && rule.source ? "replacement" : "slice",node,rule && rule.source);
    var bytes = rule && rule.source ? await exportNodePng(rule.source, scale)
      : (hiddenDescendantPaths.length > 0 || separateBlur || cloneInfo.maskType || plan.masked.has(node.id) && !captureBlur || cloneInfo.blendMode || rule && rule.config.role === "scroll")
      ? await exportNodePngWithHiddenDescendants(node, hiddenDescendantPaths, scale, separateBlur, false, cloneInfo)
      : !hasBackgroundBlur && node !== root &&
        await exportAlignedLeaf(node, rootBounds, scale, cloneInfo);
    // 对齐副本失败时，取消后不再触发原节点的第二次渲染。
    if (!bytes) {
      checkExport(job);
      bytes = await exportNodePng(node,scale);
    }
    var imagePath = "layers/" + safeFileName(node.id) + ".png";
    sending = addExportAsset(assets,imagePath,bytes,job);

    // 切图可能因为子级溢出/阴影而比节点 bounds 大；记录实际导出画布，
    // 导入端直接按画布放置，避免再用参考图尺寸反推倍率。
    var pngSize = readPngSize(bytes);
    bytes = null;
    if (sending) await sending;
    var exportInfo = rule && rule.source ? replacementExportBounds(rule.source,node,pngSize,scale)
      : resolveExportBounds(node, hiddenIds, pngSize, scale);
    if (cloneInfo.bounds && pngSize && Math.abs(cloneInfo.bounds.width * scale - pngSize.width) <= 2 &&
        Math.abs(cloneInfo.bounds.height * scale - pngSize.height) <= 2) {
      exportInfo = { bounds: cloneInfo.bounds, exact: true };
    }
    var layer = createLayerDto(rootBounds, node, bounds, imagePath, layers.length, exportInfo, pngSize, root.id, hiddenIds);
    if (path) layer.compositePath = path;
    if (cloneInfo.maskType) layer.maskType = cloneInfo.maskType;
    if (cloneInfo.blendMode && !ownFill) layer.blendMode = cloneInfo.blendMode;
    if (hasBackgroundBlur) {
      // 已包含模糊的位图禁止消费端再叠一遍效果。原始效果在 nodes 中保留。
      layer.backdrop = captureBlur ? "capture" : "separate";
      if (captureBlur) delete layer.backgroundBlur;
    }
    // 普通图形没有主组件，密集切图时也不需要为每张图排队一次异步查询。
    layer.origin = node.type === "INSTANCE" || node.type === "COMPONENT"
      ? await componentOrigin(node,componentCache) : undefined;
    checkExport(job);
    // 仅当导出的父级没有改变时继承约束。Auto Layout 子级保留视觉位置，由配方明确指定适配。
    if (recipe && options.recipe.responsive) {
      var layoutParent = rule && rule.parentId || root.id;
      var direct = node.parent && node.parent.id === layoutParent && (!node.parent.layoutMode || node.parent.layoutMode === "NONE");
      var constraints = direct && node.constraints || {};
      var explicit = rule && rule.config || {};
      var background = node.id === root.id;
      layer.anchorX = explicit.anchorX || (background ? "STRETCH" : constraints.horizontal || "CENTER");
      layer.anchorY = explicit.anchorY || (background ? "STRETCH" : constraints.vertical || "CENTER");
      if (explicit.followSlider) layer.anchorX = layer.anchorY = "CENTER";
    }
    if (rule) {
      var config = rule.config;
      layer.nodeName = config.name || layer.nodeName;
      layer.ui = { bindingKey: config.bindingKey || "", percentOf: config.percentOf || "",
        followSlider: config.followSlider || "", parentId: rule.parentId, role: config.role || "image", group: config.group || "", sourceId: config.sourceId || "",
        stateId: config.stateId || "", selected: !!config.selected, value: config.value || 0,
        shared: !!config.shared, viewportHeight: config.viewportHeight || 0, stateImage: "" };
      if (rule.state) {
        layer.ui.stateImage = "states/" + safeFileName(node.id) + ".png";
        setRenderTarget(job,root,"state",node,rule.state);
        sending = addExportAsset(assets,layer.ui.stateImage,rule.badge
          ? await exportStateWithBadge(rule.state, rule.badge, config.badge, scale)
          : await exportNodePng(rule.state, scale),job);
        if (sending) await sending;
      }
    }
    if (composite && node === root) {
      layer.nodeName = "Background";
    }
    layers.push(layer);
  }

  if (assets.length === 0) {
    throw new Error(t("emptyExport"));
  }

  report(t("generatingPackage"), 0.95);
  if (job && job.sentImages) await sendExportImages(job,assets,true);
  if (job && scope.count >= 64) await yieldExport(job);
  var rootOrigin = await componentOrigin(root,componentCache);
  checkExport(job);
  var manifest = {
    imageScale: scale,
    selectedNodeId: root.id,
    origin: rootOrigin,
    selectedNodeName: root.name || "Selection",
    selectedNodeType: root.type || "FRAME",
    // 只有 Frame 类节点会显式提供 clipsContent；GROUP 默认不裁剪。
    clipsContent: root.clipsContent === undefined
      ? (root.type === "FRAME" || root.type === "COMPONENT" || root.type === "INSTANCE")
      : root.clipsContent === true,
    clipsContentVersion: 1,
    containerSliceStrategy: containerStrategy,
    textImportMode: "metadata",
    rootBounds: rootBounds,
    referenceImage: mode === "noReference" ? "" : "reference.png",
    layers: layers
  };

  if (referenceExportInfo) {
    manifest.rootExportBounds = referenceExportInfo.bounds;
    manifest.rootExportBoundsExact = referenceExportInfo.exact;
  }

  if (referencePngSize) {
    manifest.referenceTextureWidth = referencePngSize.width;
    manifest.referenceTextureHeight = referencePngSize.height;
  }

  // 构建节点树时一并记录特效，避免再次遍历宿主对象。
  manifest.effectDiagnostics = [];
  if (recipe) {
    manifest.recipeVersion = 1;
    if (options.recipe.responsive) manifest.responsive = true;
    manifest.excludedNodeIds = options.recipe.exclude || [];
  }
  if (composite) {
    manifest.bakedBackgroundThrough = options.bakeBackgroundThrough;
  }

  // 分层位图未带父级透明度。显式标记可区分全透明和旧包未提供数值两种情况。
  if (layers.length && root.opacity < 1 && !layers.some(function (layer) { return layer.nodeId === root.id; })) {
    separateOpacity = true;
  }
  checkExport(job);
  return buildDesign(root, manifest, assets, now, separateOpacity, options, componentCache,job);
}

// 规则描述需要保留的最小编辑单元。未覆盖的子树继续使用默认切图策略。
async function prepareRecipe(root, spec, mode, bakeThrough,job) {
  if (mode === "referenceOnly" || mode === "markedOnly" || root.type !== "FRAME") throw new Error("Recipe requires an auto-sliced Frame.");
  var children = getChildren(root);
  var exclude = [], skip = {}, rules = {}, nodes = [];
  var requested = spec.layers || [];
  if ((spec.exclude || []).length && (bakeThrough || !root.clipsContent)) {
    throw new Error("Transparent overlays require a clipped frame without a baked background.");
  }
  (spec.exclude || []).forEach(function (id) {
    var index = children.findIndex(function (child) { return child.id === id; });
    if (index < 0 || children.slice(0, index).some(function (n) {
      return isVisible(n) && (n.type !== "RECTANGLE" || n.isMask);
    }) || children[index].type !== "RECTANGLE" || children[index].isMask || !isVisible(children[index])) {
      throw new Error("Only visible direct background rectangles may be excluded: " + id);
    }
    skip[id] = true;
    exclude.push([index]);
  });
  var page = root;
  while (page.parent && page.type !== "PAGE") page = page.parent;
  function checkAsset(entry,id,target,loose) {
    var parent = entry;
    while (parent && parent !== page && parent.id !== page.id) {
      if (parent.visible === false || parent.id === root.id) throw new Error("Invalid source: " + id);
      parent = parent.parent;
    }
    var b = getRootBounds(entry), t = getRootBounds(target);
    if (!parent || entry.id !== id || entry.id === root.id || !isScreenNode(entry) || !b || !t || (!loose && (Math.abs(b.width - t.width) > 2 || Math.abs(b.height - t.height) > 2))) {
      throw new Error("Source must be a matching screen on the same page: " + id);
    }
  }
  async function asset(id, target, loose) {
    if (!id) return null;
    var entry = await getAgentNode(id);
    checkExport(job);
    checkAsset(entry,id,target,loose);
    return entry;
  }
  var byId = {}, bindings = Object.create(null);
  requested.forEach(function (config) {
    if (byId[config.nodeId] || skip[config.nodeId]) throw new Error("Conflicting layer: " + config.nodeId);
    // 导出前校验业务键，不能将装饰图或按钮误当成可写文字。
    if (config.bindingKey) {
      if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(config.bindingKey) || bindings[config.bindingKey])
        throw new Error("Invalid or duplicate bindingKey.");
      bindings[config.bindingKey] = config;
    }
    byId[config.nodeId] = config;
  });
  function walk(node, owner, path) {
    if (!node || !isVisible(node) || skip[node.id]) return;
    var config = byId[node.id];
    if (config) {
      if (!hasUsableBounds(node) || !isRenderableNode(node)) throw new Error("Invalid layer: " + node.id);
      if (owner) {
        if (owner.config.sourceId || owner.config.shared || ["image","button"].indexOf(owner.config.role) < 0) throw new Error("An asset replacement cannot contain extracted layers.");
        owner.hidden.push(path);
      }
      owner = rules[node.id] = { parentId: owner ? owner.node.id : "", config: config, node: node, hidden: [] };
      nodes.push(node);
      path = [];
    } else if (!owner && !hasMappedDescendant(node, byId)) {
      collectAutoSliceNodes(root, node, nodes);
      return;
    } else if (!owner && hasVisualSelf(node)) {
      nodes.push(node);
    }
    getChildren(node).forEach(function (child, i) { walk(child, owner, path.concat(i)); });
  }
  if (!exclude.length && hasVisualSelf(root)) nodes.push(root);
  children.forEach(function (node, i) { walk(node, null, [i]); });
  if (!nodes.length) throw new Error("No foreground left.");
  var stop = children.findIndex(function (child) { return child.id === bakeThrough; });
  for (var i = 0; i < requested.length; i++) {
    var c = requested[i], r = rules[c.nodeId];
    if (!r || children.slice(0, stop + 1).some(function (n) { return n.id === c.nodeId; })) {
      throw new Error("Missing, hidden or baked target: " + c.nodeId);
    }
    if ((c.role === "toggle" || c.role === "slider") && !c.stateId ||
        c.stateId && ["button", "toggle", "slider"].indexOf(c.role) < 0 ||
        c.group && c.role !== "toggle" || c.shared && ["button", "image"].indexOf(c.role) < 0)
      throw new Error("Invalid control state: " + c.nodeId);
    if (r.node.type === "TEXT" && (c.sourceId || c.stateId || c.role !== "image")) throw new Error("Keep text separate from controls.");
    if (c.percentOf && (!c.bindingKey || r.node.type !== "TEXT" || c.shared || c.followSlider ||
        c.percentOf && (!bindings[c.percentOf] || bindings[c.percentOf].role !== "slider")))
      throw new Error("Invalid text binding: " + c.nodeId);
    if (c.followSlider && (!rules[c.followSlider] || rules[c.followSlider].config.role !== "slider" ||
        nodes.indexOf(rules[c.followSlider].node) >= nodes.indexOf(r.node) || r.parentId)) {
      throw new Error("Slider decoration must follow its track.");
    }
    r.source = await asset(c.sourceId, r.node, false);
    r.state = await asset(c.stateId, r.node, c.role === "slider");
    if (c.badge) {
      if (c.role !== "toggle" || r.state.type !== "FRAME") throw new Error("Badge requires a selected frame.");
      r.badge = await asset(c.badge.sourceId, r.node, true);
      var bb = getRootBounds(r.badge), tb = getRootBounds(r.state);
      if (c.badge.x < 0 || c.badge.y < 0 || c.badge.x + bb.width > tb.width + 1 ||
          c.badge.y + bb.height > tb.height + 1) throw new Error("Badge outside state frame.");
    }
  }
  // 后续异步查询期间，先前解析的素材可能已移到别页。交给预检和渲染前同步复核。
  requested.forEach(function (item) {
    var rule = rules[item.nodeId];
    if (rule.source) checkAsset(rule.source,item.sourceId,rule.node,false);
    if (rule.state) checkAsset(rule.state,item.stateId,rule.node,item.role === "slider");
    if (rule.badge) checkAsset(rule.badge,item.badge.sourceId,rule.node,true);
  });
  return { nodes: nodes, rules: rules, exclude: exclude };
}

// 部分交付稿将选中角标单独切出，合到状态图中即可，无需再加一层 Image。
async function exportStateWithBadge(state, badge, position, scale) {
  var frame = state.clone(), mark;
  try {
    mark = badge.clone();
    frame.appendChild(mark);
    if (frame.layoutMode && frame.layoutMode !== "NONE") mark.layoutPositioning = "ABSOLUTE";
    mark.x = position.x;
    mark.y = position.y;
    return await exportNodePng(frame, scale);
  } finally {
    removeExportCopies(frame,mark);
  }
}

// 只允许显式选择的连续静态矩形和矢量底图。让 Figma 在完整上下文中计算模糊和混合，
// 临时副本隐藏所有前景，避免未被自动切图选中的前景残留在背景中。
function planStaticBackground(root, nodes, throughId, mode) {
  if (!throughId) return null;
  if (root.type !== "FRAME" || mode === "markedOnly" || mode === "referenceOnly") {
    throw new Error("Background baking requires a Frame and automatic slicing.");
  }
  var children = getChildren(root);
  var stop = children.findIndex(function (child) { return child.id === throughId; });
  if (stop < 0 || !isVisible(children[stop])) {
    throw new Error("Background boundary must be a visible direct child of the frame.");
  }
  // 未裁剪的 Frame 只接受没有明显外溢的背景，避免导出巨大画布。
  if (!root.clipsContent) {
    var rb = getRootBounds(root);
    for (var k = 0; k <= stop; k++) {
      var bb = getRootBounds(children[k]);
      if (bb && (bb.x < rb.x - 1 || bb.y < rb.y - 1 ||
          bb.x + bb.width > rb.x + rb.width + 1 || bb.y + bb.height > rb.y + rb.height + 1))
        throw new Error("Unclipped background extends outside the frame.");
    }
  }
  var background = {};
  var hasBlur = false;
  background[root.id] = true;
  var hiddenPaths = [];
  for (var i = 0; i < children.length; i++) {
    var child = children[i];
    if (i > stop) {
      hiddenPaths.push([i]);
    } else if (isVisible(child)) {
      if ((child.type !== "RECTANGLE" && child.type !== "VECTOR") || child.isMask ||
          (child.reactions && child.reactions.length) || getChildren(child).length) {
        throw new Error("Only consecutive static background rectangles or vectors can be baked.");
      }
      if (getBackgroundBlurEffect(child)) hasBlur = true;
      background[child.id] = true;
    }
  }
  var foreground = nodes.filter(function (node) { return !background[node.id]; });
  if (!foreground.length) throw new Error("No foreground layers remain after background baking.");
  return { nodes: [root].concat(foreground), hiddenPaths: hiddenPaths, hasBlur: hasBlur };
}
