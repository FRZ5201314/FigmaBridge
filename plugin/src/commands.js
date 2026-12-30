async function handleAgentCommand(requestId, command) {
  if (!command || !command.type) {
    figma.ui.postMessage({
      type: "agent-result",
      requestId: requestId,
      ok: false,
      error: "Missing agent command."
    });
    return;
  }

  // 取消指令不占用常规命令槽，也不允许旧请求取消新任务。
  if (command.type === "cancel-export") {
    stopExport(command.payload && command.payload.requestId,true);
    return;
  }
  if (command.type === "cancel") {
    var target = command.payload && command.payload.requestId;
    var stopped = stopExport(target,true);
    if (target && renderJob && renderJob.requestId === target) {
      renderJob.cancelled = true;
      stopped = true;
    }
    figma.ui.postMessage({
      type: "agent-result",
      requestId: requestId,
      ok: true,
      result: { cancelled: stopped }
    });
    return;
  }

  if (agentBusy || manualBusy) {
    figma.ui.postMessage({
      type: "agent-result",
      requestId: requestId,
      ok: false,
      error: "The plugin is busy with another export."
    });
    return;
  }

  agentBusy = true;
  var job = null;
  try {
    var result;
    if (command.type === "list-resources") {
      result = await listLocalResources(command.payload || {});
    } else if (command.type === "preview-adjust") {
      result = await previewAdjustment(command.payload || {});
    } else if (command.type === "apply-adjust") {
      result = await applyAdjustment(command.payload || {});
      postSelection(true);
    } else if (command.type === "preview-create") {
      result = previewCreation(command.payload || {});
    } else if (command.type === "apply-create") {
      result = await applyCreation(command.payload || {});
      postSelection(true);
    } else if (command.type === "preview-batch") {
      result = previewBatch(command.payload || {});
    } else if (command.type === "apply-batch") {
      result = await applyBatch(command.payload || {});
      postSelection(true);
    } else if (command.type === "preview-edit") {
      result = previewEdit(command.payload || {});
    } else if (command.type === "apply-edit") {
      result = await applyEdit(command.payload || {});
      // 改名不会触发选区切换事件，主动刷新面板摘要。
      postSelection(true);
    } else if (command.type === "selection") {
      result = selectionSnapshot();
    } else if (command.type === "list-pages") {
      result = agentListPages();
    } else if (command.type === "resolve-id") {
      result = await resolveSource(command.payload);
    } else if (command.type === "check-screens") {
      result = await checkAgentScreens(command.payload.nodeIds);
    } else if (command.type === "get-screen-details") {
      result = await agentGetScreenDetails(command.payload || {});
    } else if (command.type === "list-screens") {
      result = await agentListScreens(command.payload || {});
    } else if (command.type === "render-screens") {
      renderJob = {requestId:requestId,cancelled:false};
      result = await agentRenderScreens(command.payload || {},renderJob);
    } else if (command.type === "preflight-export") {
      result = await agentPreflightExport(command.payload || {});
    } else if (command.type === "export-screen") {
      if (!exportAllowed) throw new Error("Enable AI export in the plugin.");
      job = beginExport(requestId,true,command.maxBodyBytes,command);
      result = await agentExportScreen(command.payload || {},job);
      checkExport(job);
    } else {
      throw new Error("Unknown agent command: " + command.type);
    }

    figma.ui.postMessage({
      type: "agent-result",
      requestId: requestId,
      ok: true,
      imageBytes: job && job.sentBytes,
      slowest: slowestRenderReport(job),
      result: result
    });
  } catch (error) {
    figma.ui.postMessage({
      type: "agent-result",
      requestId: requestId,
      ok: false,
      cancelled:!!(job && job.cancelled),
      slowest:job && job.cancelled && !(error && error.cleanupIds) ? slowestRenderReport(job) : undefined,
      cleanupIds:job && error && error.cleanupIds,
      error: error && error.message ? error.message : String(error)
    });
  } finally {
    if (job) activeExport = null;
    agentBusy = false;
    renderJob = null;
  }
}

async function loadAllPages() {
  if (typeof figma.loadAllPagesAsync !== "function") {
    return;
  }

  try {
    await figma.loadAllPagesAsync();
  } catch (error) {
    // 个别文件/权限下无法加载全部页面时，退回当前已加载的页面继续扫描。
  }
}

function isScreenNode(node) {
  return !!node && (node.type === "FRAME" || node.type === "COMPONENT" || node.type === "INSTANCE");
}

// 目录只访问页面自身的字段，避免打开大型文件时加载所有图层。
function agentListPages() {
  var key = getFileKey();
  return {
    fileKey: key,
    documentId: documentIdentity(),
    fileId: sourceId(key, "F"),
    fileName: figma.root.name || "",
    currentPageId: figma.currentPage.id || "",
    pages: figma.root.children.map(function (page) {
      return { pageId: page.id, pageName: page.name || "", sourceId: sourceId(key, "P", page.id) };
    })
  };
}

// 仅穿透组织用的容器；遇到界面就停止，避免把内部按钮重复列为界面。
function walkScreens(parent, section, path, includeHidden, visit) {
  var children = getChildren(parent);
  for (var i = 0; i < children.length; i++) {
    var node = children[i];
    if (!includeHidden && node.visible === false) {
      continue;
    }
    if (isScreenNode(node)) {
      if (visit(node, section, path)) {
        return true;
      }
    } else if (node.type === "SECTION" || node.type === "GROUP" || node.type === "COMPONENT_SET") {
      // 组件集是变体容器，不能作为一个页面导出。组件本身仍是遍历终点。
      if (walkScreens(node, node.type === "SECTION" ? node : section,
          path.concat(node.name || ""), includeHidden, visit)) {
        return true;
      }
    }
  }
  return false;
}

async function agentListScreens(payload) {
  var pageFilter = payload.pageId || "";
  var includeHidden = payload.includeHidden === true;
  var maxScreens = Math.max(1, Math.min(500, Number(payload.maxScreens) || 200));
  var includeTextDigest = payload.includeTextDigest !== false;
  var pages = [];
  var pageErrors = [];
  var total = 0;
  var nextCursor = null;
  var pageNodes = figma.root.children.filter(function (page) {
    return (!pageFilter || page.id === pageFilter) && (includeHidden || page.visible !== false);
  });
  if (pageFilter && !pageNodes.length) {
    throw new Error("Page not found: " + pageFilter);
  }

  // 游标指向下一个未返回的节点。设计稿变化导致节点消失时要求重新扫描。
  var resume = null;
  if (payload.cursor) {
    try {
      resume = JSON.parse(payload.cursor);
    } catch (error) {
      throw new Error("Invalid cursor. Restart the scan.");
    }
    if (!resume || resume.session !== sessionDocumentId || resume.document !== documentIdentity() ||
        !resume.page || !resume.node || resume.filter !== pageFilter || resume.hidden !== includeHidden) {
      throw new Error("Invalid cursor or changed filters. Restart the scan.");
    }
  }

  for (var i = 0; i < pageNodes.length; i++) {
    var page = pageNodes[i];
    if (resume && page.id !== resume.page) {
      continue;
    }
    var screens = [];
    try {
      if (typeof page.loadAsync === "function") {
        await page.loadAsync();
      }
      walkScreens(page, null, [], includeHidden, function (node, section, path) {
        if (resume && node.id !== resume.node) {
          return false;
        }
        resume = null;
        if (total >= maxScreens) {
          nextCursor = JSON.stringify({ session:sessionDocumentId, document:documentIdentity(),
            page: page.id, node: node.id, filter: pageFilter, hidden: includeHidden });
          return true;
        }
        var summary = createAgentScreenSummary(node, page, section, includeTextDigest, payload.analysisOnly===true);
        summary.ancestorPath = path;
        screens.push(summary);
        total++;
        return false;
      });
      if (!nextCursor || screens.length) {
        pages.push({ pageId: page.id, pageName: page.name || "", screens: screens });
      }
    } catch (error) {
      total -= screens.length;
      pageErrors.push({ pageId: page.id, pageName: page.name || "", error: String(error) });
    }
    if (nextCursor || resume) {
      break;
    }
  }
  if (resume) {
    throw new Error("Stale cursor or unavailable page. Restart the scan.");
  }
  return {
    fileKey: getFileKey(),
    fileName: figma.root.name || "",
    pluginVersion: PLUGIN_VERSION,
    pages: pages,
    totalScreens: total,
    hasMore: !!nextCursor,
    nextCursor: nextCursor,
    pageErrors: pageErrors,
    complete: !nextCursor && !pageErrors.length
  };
}

// 计划预检只核对节点与名称，避免重复渲染和传输设计内容。
async function checkAgentScreens(nodeIds) {
  var screens = [];
  for (var i = 0; i < nodeIds.length; i++) {
    var node = await getAgentNode(nodeIds[i]);
    if (isScreenNode(node)) {
      var page = owningPage(node);
      screens.push({ nodeId: node.id, name: node.name || "", pageId: page ? page.id : "" });
    }
  }
  return { fileKey: getFileKey(), screens: screens };
}

// 仅依据 Figma 的主组件关系识别变体。远程库不可访问时保留未知状态。
async function componentOrigin(node, cache) {
  if (!node || (node.type !== "INSTANCE" && node.type !== "COMPONENT")) return undefined;
  try {
    var main = await mainComponent(node,cache);
    if (!main) return { unresolved: true };
    var set = main.parent && main.parent.type === "COMPONENT_SET" ? main.parent : null;
    var values = node.variantProperties || main.variantProperties || {};
    return {
      componentId: main.id, componentKey: main.key || "", componentName: main.name || "",
      setId: set ? set.id : "", setKey: set ? set.key || "" : "", setName: set ? set.name || "" : "",
      properties: Object.keys(values).sort().map(function (key) { return { name: key, value: String(values[key]) }; })
    };
  } catch (_) { return { unresolved: true }; }
}

/** 分析只取布局和比对依据。一次同步遍历避免跨批读取时父子关系被重排。 */
function analysisTree(root,pageId) {
  var page = owningPage(root);
  if (!page || page.id!==pageId || root.type!=="FRAME" || root.visible===false)
    throw new Error("Analyze a visible frame on the requested page.");
  var limit = 10000, depthLimit = 128, nodes = [], reason = "", deepest = 0;
  function visit(node,parentId,depth) {
    if (node.visible===false) return;
    if (nodes.length>=limit || depth>depthLimit) {
      reason = nodes.length>=limit ? "node-limit" : "depth-limit";
      return;
    }
    deepest = Math.max(depth,deepest);
    var item = {nodeId:node.id,parentId:parentId,name:(node.name || "").slice(0,160),
      type:node.type,bounds:getRootBounds(node),clipsContent:!!node.clipsContent,
      interactive:Array.isArray(node.reactions) && node.reactions.length>0};
    if (node.type==="TEXT") item.text = previewCharacters(String(node.characters || ""));
    if (depth===1 && node.type==="RECTANGLE") {
      item.isMask = node.isMask===true;
      item.imageFill = Array.isArray(node.fills) && node.fills.some(function (p) {return p.visible!==false && p.type==="IMAGE";});
      item.effectTypes = Array.isArray(node.effects) ? node.effects.filter(function (e) {
        return e.visible!==false;
      }).map(function (e) {return e.type;}) : [];
    }
    nodes.push(item);
    var children = getChildren(node);
    for (var i=0; !reason && i<children.length; i++) visit(children[i],node.id,depth+1);
  }
  visit(root,"",0);
  // 未取全的子树不用于生成配方，也无需将整个前缀传出沙箱。
  return {nodeId:root.id,pageId:page.id,nodes:reason ? [] : nodes,truncated:!!reason,
    coverage:{nodes:nodes.length,deepest:deepest,nodeLimit:limit,depthLimit:depthLimit,reason:reason}};
}

// 详情限制深度、节点数和文本长度；按父节点 ID 重组子树，无需传输图片。
async function agentGetScreenDetails(payload) {
  var root = await getAgentNode(payload.nodeId);
  if (!root || root.type === "DOCUMENT" || root.type === "PAGE") {
    throw new Error("Screen or layer not found: " + payload.nodeId);
  }
  if (payload.analysisOnly===true) return analysisTree(root,payload.pageId);
  var limit = clampNumber(payload.maxNodes, 100, 1, 500);
  var maxDepth = clampNumber(payload.depth, 3, 0, 10);
  var nodes = [], sources = [], cache = new Map();
  var truncated = false;
  // 大容器先分页列出直接子项，再按节点分别深入。游标绑定会话与父级，拒绝跨文档续读。
  var nextChildCursor = null, start = 0;
  var scope = {session:sessionDocumentId,document:documentIdentity(),root:root.id,hidden:!!payload.includeHidden};
  if (payload.childCursor) {
    var cursor;
    try { cursor = JSON.parse(payload.childCursor); } catch (_) { cursor = null; }
    if (!cursor || maxDepth !== 1 || limit < 2 || Object.keys(scope).some(function (k) { return scope[k] !== cursor[k]; }))
      throw new Error("Invalid child cursor or filters. Restart with depth 1 and maxNodes >= 2.");
    var target = getChildren(root)[cursor.index];
    if (!Number.isInteger(cursor.index) || cursor.index < 1 || !target || target.id !== cursor.next ||
        (!payload.includeHidden && target.visible === false)) throw new Error("Stale child cursor. Restart this node.");
    start = cursor.index;
  }
  async function visit(node, parentId, depth, parentMode) {
    if (node.visible === false && !payload.includeHidden && node !== root) {
      return;
    }
    if (depth > maxDepth || nodes.length >= limit) {
      truncated = true;
      return;
    }
    var children = getChildren(node);
    if (includeNodeMetadata(payload)) sources.push(node);
    var item = {
      nodeId: node.id, parentId: parentId, type: node.type, name: node.name || "",
      visible: node.visible !== false, bounds: getRootBounds(node), childCount: children.length,
      text: node.type === "TEXT" ? previewCharacters(String(node.characters || "")) : undefined,
      itemSpacing: node.itemSpacing, paddingLeft: node.paddingLeft, paddingRight: node.paddingRight,
      paddingTop: node.paddingTop, paddingBottom: node.paddingBottom,
      origin: await componentOrigin(node,cache), layoutMode: node.layoutMode, constraints: node.constraints, variantProperties: node.variantProperties,
      isMask: node.isMask === true, clipsContent: node.clipsContent, hasExportSettings: hasExportSettings(node),
      imageFill: Array.isArray(node.fills) && node.fills.some(function (p) { return p.visible !== false && p.type === "IMAGE"; }),
      interactive: Array.isArray(node.reactions) && node.reactions.length > 0,
      effectTypes: Array.isArray(node.effects) ? node.effects.filter(function (effect) {
        return effect.visible !== false;
      }).map(function (effect) { return effect.type; }) : []
    };
    readLayout(node,item,parentMode);
    nodes.push(item);
    if (depth === maxDepth) {
      if (children.some(function (child) { return payload.includeHidden || child.visible !== false; })) truncated = true;
      return;
    }
    for (var i = depth === 0 ? start : 0; i < children.length; i++) {
      if (nodes.length >= limit) {
        if (!payload.includeHidden && children[i].visible === false) continue;
        if (depth === 0 && maxDepth === 1 && limit >= 2)
          nextChildCursor = JSON.stringify(Object.assign({},scope,{index:i,next:children[i].id}));
        truncated = true;
        break;
      }
      await visit(children[i], node.id, depth + 1, node.layoutMode);
    }
  }
  await visit(root, "", 0, root.parent && root.parent.layoutMode);
  var details = { fileKey: getFileKey(), nodeId: root.id, nodes: nodes, truncated: truncated };
  if (maxDepth === 1 && limit >= 2) details.nextChildCursor = nextChildCursor;
  await attachNodeMetadata(details,sources,payload,cache,true);
  return details;
}

function createAgentScreenSummary(node, page, section, includeTextDigest, analysisOnly) {
  var bounds = getRootBounds(node);
  var set = node.parent && node.parent.type === "COMPONENT_SET" ? node.parent : null;
  return {
    sourceId: sourceId(getFileKey(), "N", node.id),
    nodeId: node.id,
    name: node.name || "",
    type: node.type || "FRAME",
    componentSet: set ? { nodeId: set.id, name: set.name || "", properties: node.variantProperties || {} } : undefined,
    pageId: page ? page.id : "",
    pageName: page ? (page.name || "") : "",
    sectionId: section ? section.id : "",
    sectionName: section ? (section.name || "") : "",
    bounds: bounds
      ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
      : { x: 0, y: 0, width: 0, height: 0 },
    childCount: getChildren(node).length,
    // 分析额外读一个条目和一个字符，区分恰好达到上限和内容被截断。
    textDigest: includeTextDigest ? collectTextDigest(node, analysisOnly ? 13 : 12, analysisOnly ? 49 : 48) : [],
    assetParentId: analysisOnly && node.parent ? node.parent.id : undefined,
    fontFamilies: analysisOnly ? [] : collectFontFamilies(node, 12)
  };
}

function collectTextDigest(root, maxItems, maxChars) {
  var items = [];

  function visit(node) {
    if (!isVisible(node) || items.length >= maxItems) {
      return;
    }

    if (node.type === "TEXT" && typeof node.characters === "string") {
      var text = node.characters.replace(/\s+/g, " ").trim();
      if (text) {
        items.push(text.length > maxChars ? text.slice(0, maxChars) : text);
      }
    }

    var children = getChildren(node);
    for (var i = 0; i < children.length && items.length < maxItems; i++) {
      visit(children[i]);
    }
  }

  visit(root);
  return items;
}

function collectFontFamilies(root, maxItems) {
  var seen = {};
  var items = [];

  function add(family) {
    if (!family || seen[family] || items.length >= maxItems) {
      return;
    }

    seen[family] = true;
    items.push(family);
  }

  function visit(node) {
    if (!isVisible(node) || items.length >= maxItems) {
      return;
    }

    if (node.type === "TEXT") {
      try {
        if (!isMixedValue(node.fontName) && node.fontName && node.fontName.family) {
          add(node.fontName.family);
        } else if (typeof node.getRangeAllFontNames === "function" && node.characters) {
          var names = node.getRangeAllFontNames(0, node.characters.length);
          for (var i = 0; i < names.length; i++) {
            add(names[i].family);
          }
        }
      } catch (error) {
        // 混合字体读取失败时忽略，不阻塞整个扫描。
      }
    }

    var children = getChildren(node);
    for (var j = 0; j < children.length && items.length < maxItems; j++) {
      visit(children[j]);
    }
  }

  visit(root);
  return items;
}

async function getAgentNode(nodeId) {
  if (!nodeId) return null;
  var node;
  if (typeof figma.getNodeByIdAsync === "function") {
    node = await figma.getNodeByIdAsync(nodeId);
  } else if (typeof figma.getNodeById === "function") {
    node = figma.getNodeById(nodeId);
    if (!node) {
      await loadAllPages();
      node = figma.getNodeById(nodeId);
    }
  }
  // 只有实际属于文件页面的节点才能成为查询、渲染或配方素材的直接目标。
  return documentPage(node) && node.id===nodeId ? node : null;
}

async function agentRenderScreens(payload,job) {
  var nodeIds = Array.isArray(payload.nodeIds) ? payload.nodeIds : [];
  var scale = clampNumber(payload.scale, 0.25, 0.02, 2);
  var items = [];

  for (var i = 0; i < nodeIds.length; i++) {
    if (job && job.cancelled) throw new Error("Cancelled.");

    var node = await getAgentNode(nodeIds[i]);
    if (job && job.cancelled) throw new Error("Cancelled.");
    if (payload.analysisOnly===true && (!node || !owningPage(node) || owningPage(node).id!==payload.pageId ||
        node.visible===false || typeof node.exportAsync!=="function")) continue;
    if (!node) {
      throw new Error("Figma node not found: " + nodeIds[i]);
    }

    if (typeof node.exportAsync !== "function") {
      throw new Error("Node does not support PNG export: " + (node.name || node.id));
    }

    var bytes;
    try {
      bytes = await exportNodePng(node, scale);
    } catch (error) {
      // 分析允许单张缺图，普通渲染与用户取消仍报错。
      if (payload.analysisOnly!==true || (job && job.cancelled)) throw error;
      continue;
    }
    if (job && job.cancelled) throw new Error("Cancelled.");
    var size = readPngSize(bytes);
    items.push({
      nodeId: node.id,
      name: node.name || "",
      width: size ? size.width : 0,
      height: size ? size.height : 0,
      renderBounds: node.absoluteRenderBounds || null,
      pngBase64: bytesToBase64(bytes)
    });
  }

  return { items: items };
}

/** 异步查询和准备配方前后都要核对身份，防止跨页或会话切换后沿用旧结果。 */
function checkExportTarget(node,page,payload) {
  if (!page || owningPage(node) !== page || (payload.pageId && page.id !== payload.pageId))
    throw new Error("Node moved to another page.");
  if ((payload.fileKey && payload.fileKey !== getFileKey()) ||
      (payload.documentId && payload.documentId !== documentIdentity())) throw new Error("Document changed.");
}

async function getExportTarget(payload,job) {
  var node = await getAgentNode(payload.nodeId);
  checkExport(job);
  if (!node) {
    throw new Error("Figma node not found: " + payload.nodeId);
  }

  var page = owningPage(node);
  checkExportTarget(node,page,payload);
  return {node:node,page:page};
}

/** 预检独立于渲染入口，不创建副本、不请求 PNG、不读取可选元数据。 */
async function agentPreflightExport(payload) {
  var target = await getExportTarget(payload), node = target.node, options = payload.options || {};
  var limit = options.sliceLimit === undefined ? 0 : options.sliceLimit;
  if (!Number.isInteger(limit) || limit < 0 || limit > 10) throw new Error("sliceLimit must be an integer from 0 to 10.");
  // 省略时不读字体。显式传 0 仅返回统计，不披露字体名称。
  var fontLimit = options.fontGroupLimit;
  if (fontLimit !== undefined && (!Number.isInteger(fontLimit) || fontLimit < 0 || fontLimit > 20))
    throw new Error("fontGroupLimit must be an integer from 0 to 20.");
  if (options.checkImageReferences !== undefined && typeof options.checkImageReferences !== "boolean")
    throw new Error("checkImageReferences must be a boolean.");
  var textNodes = fontLimit === undefined ? null : [];
  var imageNodes = options.checkImageReferences ? [] : null;
  var scope = exportScope(node,options,options.recipe ? null : textNodes,options.recipe ? null : imageNodes);
  var recipe = options.recipe ? await prepareRecipe(node,options.recipe,scope.mode,options.bakeBackgroundThrough) : null;
  checkExportTarget(node,target.page,payload);
  // 配方会异步解析外部素材，结束后才收集目标子树，排除已移走的节点。
  if (recipe && (textNodes || imageNodes) && checkExportSize(node,textNodes,imageNodes) !== scope.count)
    throw new Error("Visible node count changed. Run preflight again.");
  // 独立收集少量标识与尺寸，不使用面板的定位记录，不返回图层名或文字内容。
  var ranking = limit ? {limit:limit,rows:[]} : null;
  var estimate = estimateExport(node,scope,options,recipe,ranking);
  if (textNodes) estimate.fonts = agentFontSummary(textNodes,fontLimit);
  if (imageNodes) estimate.imageReferences = scanImageReferences(visibleImageScope(node,target.page) ? imageNodes : []);
  if (ranking) estimate.topSlices = ranking.rows.map(function (row) {
    return {nodeId:row.owner.id,imageNodeId:row.node.id,kind:row.kind,
      width:row.width,height:row.height,rgbaBytes:row.rgbaBytes};
  });
  return {source:{documentId:documentIdentity(),pageId:target.page.id,nodeId:node.id},estimate:estimate};
}

async function agentExportScreen(payload,job) {
  var target = await getExportTarget(payload,job), node = target.node;
  checkExport(job);
  checkExportTarget(node,target.page,payload);
  // AI 可以按明确的节点导出非当前页，摘要必须仍然属于实际导出页。
  if (job) job.renderPage = target.page;
  var packageData = await exportRootNode(node,payload.options || {},postProgress,job);
  checkExport(job);
  checkExportTarget(node,target.page,payload);
  if (job && job.rowBatches) {
    await sendExportRows(job,packageData);
    checkExport(job);
    checkExportTarget(node,target.page,payload);
  }

  return {
    nodeId: node.id,
    nodeName: node.name || "Screen",
    pluginVersion: PLUGIN_VERSION,
    frameReference: payload.options && payload.options.frameReference === true ? true : undefined,
    package: packageData
  };
}
