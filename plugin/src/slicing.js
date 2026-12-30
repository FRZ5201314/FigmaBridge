// 按绘制顺序保留可独立合成的边界。蒙版、整组特效和超出局部裁剪的内容仍由原设计端输出。
function canSeparateMask(node) {
  if (!isRenderableNode(node) || !hasUsableBounds(node) || node.opacity === 0 ||
      findBackgroundBlurNode(node,{}) || Math.abs(node.rotation || 0) > .001) return false;
  if (node.maskType === "ALPHA" || node.maskType === "LUMINANCE") return true;
  // 矢量轮廓忽略透明填充。非几何类矢量蒙版仍保留为整组位图。
  return node.maskType === "VECTOR" && contains(["RECTANGLE","ELLIPSE","POLYGON","STAR","VECTOR","BOOLEAN_OPERATION"], node.type);
}

function collectIndependentSlices(root, paths, masked) {
  var nodes = [], count = 0;
  function add(node, path) {
    nodes.push(node);
    if (path.length) paths.set(node.id, path);
  }
  function visit(node, path, clippedByMask) {
    if (!isVisible(node) || !hasUsableBounds(node) || !isNodeInsideRoot(root,node) ||
        (node !== root && node.opacity === 0)) return;
    if (clippedByMask) masked.add(node.id);
    var children = getChildren(node).filter(isVisible);
    var boundary = getRootBounds(node);
    var unsafe = node.isMask || Math.abs(node.rotation || 0) > .001 || children.some(function (child) {
      if (child.isMask && (!canSeparateMask(child) || !isNodeInsideRoot(root,child))) return true;
      if (!node.clipsContent || node === root) return false;
      var b = child.absoluteRenderBounds || getRootBounds(child);
      return b && (b.x < boundary.x-.01 || b.y < boundary.y-.01 ||
        b.x+b.width > boundary.x+boundary.width+.01 || b.y+b.height > boundary.y+boundary.height+.01);
    });
    if (node !== root) {
      if (!isRenderableNode(node)) return;
      if (unsafe || !children.length || path.length >= 8 || count >= 128 ||
          (node.type !== "GROUP" && node.type !== "FRAME") || hasEffects(node) ||
          hasExportSettings(node) || hasVisiblePaints(node.strokes) ||
          (node.reactions && node.reactions.length) ||
          (node.blendMode && node.blendMode !== "PASS_THROUGH" && node.blendMode !== "NORMAL" &&
            layerBlendModes.indexOf(node.blendMode) < 0)) {
        add(node,path);
        return;
      }
      count++;
      path = path.concat(node.id);
    } else if (unsafe || !children.length || hasEffects(node)) {
      add(node,path);
      return;
    }
    var start = nodes.length;
    if (hasVisualSelf(node)) add(node,path);
    // Figma 会把后续兄弟节点的导出尺寸裁到蒙版矩形，需连同其后代在副本上恢复完整范围。
    var activeMask = clippedByMask;
    children.forEach(function (child) {
      visit(child,path,activeMask);
      if (child.isMask) activeMask = true;
    });
    // 没有可切分的后代时保留原图，防止重复应用组透明度。
    if (nodes.length === start+1 && nodes[start] === node && node !== root) {
      paths.delete(node.id);
      if (path.length > 1) paths.set(node.id,path.slice(0,-1));
    }
  }
  visit(root,[]);
  return nodes;
}

function collectImportableNodes(root, mode, containerStrategy) {
  if (mode === "markedOnly") {
    var markedOnly = [];
    collectMarkedNodes(root, root, markedOnly);
    return markedOnly;
  }

  if (mode === "autoOnly") {
    var autoOnly = [];
    collectAutoSliceNodes(root, root, autoOnly);
    return autoOnly;
  }

  var markedNodes = [];
  var autoNodes = [];
  collectMarkedNodes(root, root, markedNodes);
  collectAutoSliceNodes(root, root, autoNodes);
  return mergeMarkedAndAutoNodes(root, markedNodes, autoNodes, containerStrategy);
}

function collectMarkedNodes(root, node, results) {
  if (!node || !isVisible(node)) {
    return;
  }

  if (hasExportSettings(node) && isNodeInsideRoot(root, node) && hasUsableBounds(node)) {
    results.push(node);
  }

  var children = getChildren(node);
  for (var i = 0; i < children.length; i++) {
    collectMarkedNodes(root, children[i], results);
  }
}

function collectAutoSliceNodes(root, node, results) {
  if (!node || !isVisible(node) || !hasUsableBounds(node) || !isNodeInsideRoot(root, node)) {
    return false;
  }

  var isRoot = node === root;
  var hasOwnRootVisual = isRoot && isRenderableNode(node) && hasVisualSelf(node);
  if (hasOwnRootVisual) {
    results.push(node);
  }

  var canRenderSelf = !isRoot && isRenderableNode(node);
  if (canRenderSelf && isAtomicContainerNode(node)) {
    results.push(node);
    return true;
  }

  var isContainer = isContainerNode(node);
  if (canRenderSelf && !isContainer && hasRenderableSelf(node)) {
    results.push(node);
    return true;
  }

  var hasOwnContainerVisual = canRenderSelf && isContainer && hasVisualSelf(node);
  if (hasOwnContainerVisual) {
    results.push(node);
  }

  var hasCollectedChild = false;
  var children = getChildren(node);
  for (var i = 0; i < children.length; i++) {
    hasCollectedChild = collectAutoSliceNodes(root, children[i], results) || hasCollectedChild;
  }

  if (isRoot) {
    return hasOwnRootVisual || hasCollectedChild;
  }

  if (hasOwnContainerVisual) {
    return true;
  }

  if (canRenderSelf && !hasCollectedChild && (hasExportSettings(node) || children.length === 0 || hasRenderableSelf(node))) {
    results.push(node);
    return true;
  }

  return hasCollectedChild;
}

function mergeMarkedAndAutoNodes(root, markedNodes, autoNodes, containerStrategy) {
  var markedMap = toNodeMap(markedNodes);
  var autoMap = toNodeMap(autoNodes);
  var merged = [];
  if (root && root.id && markedMap[root.id]) {
    merged.push(markedMap[root.id]);
  } else if (root && root.id && autoMap[root.id]) {
    merged.push(autoMap[root.id]);
  }

  collectMergedNodesInDrawOrder(root, markedMap, autoMap, containerStrategy, merged, true);
  return merged;
}

// includeAuto 为 false 时只继续收集显式标记 ExportSettings 的节点：
// 已折叠的容器/实例不再补齐普通子层，避免父子切图重复叠图。
function collectMergedNodesInDrawOrder(node, markedMap, autoMap, containerStrategy, results, includeAuto) {
  if (!node) {
    return;
  }

  var children = getChildren(node);
  for (var i = 0; i < children.length; i++) {
    var child = children[i];
    if (!child || child.visible === false) continue;
    if (markedMap[child.id]) {
      // 显式标记的节点始终导出，即使它位于已折叠的容器内部。
      results.push(markedMap[child.id]);
      var expand = includeAuto && shouldExpandMarkedContainer(child, autoMap, containerStrategy);
      collectMergedNodesInDrawOrder(child, markedMap, autoMap, containerStrategy, results, expand);
      continue;
    }

    if (includeAuto && autoMap[child.id]) {
      var atomic = isAtomicContainerNode(child);
      var hasMarkedChild = hasMappedDescendant(child, markedMap);
      if (!atomic && hasMarkedChild) {
        collectMergedNodesInDrawOrder(child, markedMap, autoMap, containerStrategy, results, includeAuto);
        continue;
      }
      if (!atomic && hasVisualSelf(child) && hasMappedDescendant(child, autoMap)) {
        results.push(autoMap[child.id]);
        collectMergedNodesInDrawOrder(child, markedMap, autoMap, containerStrategy, results, includeAuto);
        continue;
      }

      results.push(autoMap[child.id]);
      // 整体折叠的实例/容器仍要保留内部显式标记的节点。
      if (hasMarkedChild) {
        collectMergedNodesInDrawOrder(child, markedMap, autoMap, containerStrategy, results, false);
      }
      continue;
    }

    collectMergedNodesInDrawOrder(child, markedMap, autoMap, containerStrategy, results, includeAuto);
  }
}

function shouldExpandMarkedContainer(node, autoMap, containerStrategy) {
  if (!node || !hasMappedDescendant(node, autoMap)) {
    return false;
  }

  if (containerStrategy === "strict") {
    return false;
  }

  if (containerStrategy === "expand") {
    return isContainerNode(node);
  }

  return isAutoLayoutNode(node) && hasAtomicDescendant(node);
}

function hasMappedDescendant(node, map) {
  var children = getChildren(node);
  for (var i = 0; i < children.length; i++) {
    var child = children[i];
    if (child.visible === false) continue;
    if (map[child.id] || hasMappedDescendant(child, map)) {
      return true;
    }
  }

  return false;
}

function collectNearestSelectedDescendantPaths(node, selectedMap) {
  var results = [];
  appendNearestSelectedDescendantPaths(node, selectedMap, [], results);
  return results;
}

function appendNearestSelectedDescendantPaths(node, selectedMap, path, results) {
  var children = getChildren(node);
  for (var i = 0; i < children.length; i++) {
    var child = children[i];
    // 隐藏分支没有入选的切片，不为其构建路径。
    if (!child || child.visible === false) continue;
    var childPath = path.concat([i]);
    if (child && child.id && selectedMap[child.id]) {
      results.push(childPath);
      continue;
    }

    appendNearestSelectedDescendantPaths(child, selectedMap, childPath, results);
  }
}

function findNodeByChildPath(node, path, childLists) {
  var current = node;
  for (var i = 0; i < path.length; i++) {
    // 一批路径常有相同的父节点。缓存限定在本次同步查找，不能跨渲染沿用。
    var children = childLists.get(current);
    if (!children) {
      children = getChildren(current);
      childLists.set(current,children);
    }
    current = children[path[i]];
    if (!current) {
      return null;
    }
  }

  return current;
}

function setNodeInvisibleForExport(node) {
  if (!node) {
    return;
  }

  if (typeof node.opacity === "number") {
    node.opacity = 0;
    return;
  }

  if (typeof node.visible === "boolean") {
    node.visible = false;
  }
}

function hasAtomicDescendant(node) {
  var children = getChildren(node);
  for (var i = 0; i < children.length; i++) {
    var child = children[i];
    if (child.visible === false) continue;
    if (isAtomicContainerNode(child) || hasAtomicDescendant(child)) {
      return true;
    }
  }

  return false;
}

function hasVisualSelf(node) {
  return hasVisiblePaints(node && node.fills)
    || hasVisiblePaints(node && node.strokes)
    || hasEffects(node)
    || hasTextCharacters(node);
}

function toNodeMap(nodes) {
  var map = {};
  for (var i = 0; i < nodes.length; i++) {
    if (nodes[i] && nodes[i].id && !map[nodes[i].id]) {
      map[nodes[i].id] = nodes[i];
    }
  }

  return map;
}

function isRenderableNode(node) {
  return contains([
    "RECTANGLE",
    "ELLIPSE",
    "POLYGON",
    "STAR",
    "VECTOR",
    "BOOLEAN_OPERATION",
    "LINE",
    "TEXT",
    "FRAME",
    "GROUP",
    "COMPONENT",
    "INSTANCE"
  ], node.type);
}

function isContainerNode(node) {
  return contains([
    "DOCUMENT",
    "CANVAS",
    "FRAME",
    "GROUP",
    "COMPONENT",
    "INSTANCE"
  ], node.type);
}

function hasIndependentChild(node) {
  return getChildren(node).some(function (child) {
    return isVisible(child) && (hasExportSettings(child) || (Array.isArray(child.reactions) && child.reactions.length > 0) ||
      hasIndependentChild(child));
  });
}

function isAtomicContainerNode(node) {
  if (!node) return false;
  if (node.type === "INSTANCE") return true;
  // 半透明组或带混合的组拆成子图会丢掉组边界。优先保留显式标记和可动态处理的玻璃层。
  if ((node.type === "GROUP" || node.type === "FRAME") &&
      (node.opacity < 1 || layerBlendModes.indexOf(node.blendMode) >= 0) &&
      !findBackgroundBlurNode(node) && !hasIndependentChild(node)) return true;
  // 纯图标的投影依赖子图形的 Alpha，单独导出外框只会得到空图。
  if (node.type === "FRAME" && !hasVisiblePaints(node.fills) && !hasVisiblePaints(node.strokes)
      && Array.isArray(node.effects) && node.effects.some(function (effect) {
        return effect.type === "DROP_SHADOW" && effect.visible !== false;
      }) && getChildren(node).length > 0 && getChildren(node).every(isIconPart)) {
    return true;
  }
  // 拆开蒙版或整组模糊会丢失倒影的透明度与裁剪。显式标记的子图仍按原策略导出。
  if (node.type !== "GROUP") return false;
  return getChildren(node).some(function (child) { return child.isMask && isVisible(child); })
    || (Array.isArray(node.effects) && node.effects.some(function (effect) {
      return effect.type === "LAYER_BLUR" && effect.visible !== false;
    }));
}

function isIconPart(node) {
  if (!isVisible(node)) return true;
  if (Array.isArray(node.reactions) && node.reactions.length > 0) return false;
  if (Array.isArray(node.fills) && node.fills.some(function (fill) { return fill.type === "IMAGE"; })) return false;
  if (node.type === "GROUP" || node.type === "FRAME") return getChildren(node).every(isIconPart);
  return contains(["RECTANGLE", "VECTOR", "BOOLEAN_OPERATION", "ELLIPSE", "POLYGON", "STAR", "LINE"], node.type);
}

function isAutoLayoutNode(node) {
  return node && (node.layoutMode === "HORIZONTAL" || node.layoutMode === "VERTICAL");
}

function hasRenderableSelf(node) {
  return hasExportSettings(node)
    || hasVisiblePaints(node.fills)
    || hasVisiblePaints(node.strokes)
    || hasEffects(node)
    || hasTextCharacters(node)
    || getChildren(node).length === 0;
}

function hasExportSettings(node) {
  return Array.isArray(node.exportSettings) && node.exportSettings.length > 0;
}

function hasVisiblePaints(paints) {
  if (!Array.isArray(paints)) {
    return false;
  }

  for (var i = 0; i < paints.length; i++) {
    if (paints[i] && paints[i].visible !== false) {
      return true;
    }
  }

  return false;
}

function hasEffects(node) {
  return Array.isArray(node.effects) && node.effects.length > 0;
}

function hasTextCharacters(node) {
  return typeof node.characters === "string" && node.characters.length > 0;
}

function isVisible(node) {
  return !node || node.visible !== false;
}

function getChildren(node) {
  // Figma 的 children 可能在每次访问时重新构造数组。
  var children = node && node.children;
  return Array.isArray(children) ? children : [];
}

function isNodeInsideRoot(root, node) {
  var rootBounds = getRootBounds(root);
  var nodeBounds = getRootBounds(node);
  if (!rootBounds || !nodeBounds) {
    return false;
  }

  return nodeBounds.x + nodeBounds.width >= rootBounds.x
    && nodeBounds.x <= rootBounds.x + rootBounds.width
    && nodeBounds.y + nodeBounds.height >= rootBounds.y
    && nodeBounds.y <= rootBounds.y + rootBounds.height;
}

function hasUsableBounds(node) {
  return !!getRootBounds(node);
}

function getRootBounds(node) {
  if (!node) {
    return null;
  }

  // 零高度/零宽度节点（如 LINE、分割线）的 absoluteBoundingBox 不可用，
  // 需回退到包含描边和效果的 absoluteRenderBounds，否则会被误判为无尺寸而跳过。
  return normalizeBounds(node.absoluteBoundingBox) || normalizeBounds(node.absoluteRenderBounds);
}

function getSliceBounds(node) {
  if (!node) {
    return null;
  }

  // 切图尺寸优先取渲染边界，保证与 exportAsync 输出的 PNG 尺寸一致。
  return normalizeBounds(node.absoluteRenderBounds) || normalizeBounds(node.absoluteBoundingBox);
}

// 读取 PNG IHDR 中的像素尺寸。exportAsync 的实际画布可能包含 effects/子级溢出，
// 不能仅用 node bounds 代替。
function readPngSize(bytes) {
  if (!bytes || bytes.length < 24) {
    return null;
  }

  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
    return null;
  }

  var width = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
  var height = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
  return width > 0 && height > 0 ? { width: width, height: height } : null;
}

function unionBounds(a, b) {
  if (!a) {
    return b;
  }

  if (!b) {
    return a;
  }

  var left = Math.min(a.x, b.x);
  var top = Math.min(a.y, b.y);
  var right = Math.max(a.x + a.width, b.x + b.width);
  var bottom = Math.max(a.y + a.height, b.y + b.height);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function shouldIncludeChildrenInExportBounds(node) {
  if (!node) {
    return false;
  }

  // SECTION 不裁剪；Frame/Component 只有 clipsContent=false 时才把子级溢出算进画布。
  // GROUP/INSTANCE 的 render bounds 已经覆盖其内容，递归反而可能把被裁剪的子级算大。
  if (node.type === "SECTION") {
    return true;
  }

  if (node.type === "FRAME" || node.type === "COMPONENT") {
    return node.clipsContent === false;
  }

  return false;
}

function computeExportBounds(node, hiddenIds) {
  if (!node
    || node.visible === false
    || node.opacity === 0
    || (hiddenIds && hiddenIds[node.id])) {
    return null;
  }

  var bounds = getSliceBounds(node);
  if (!shouldIncludeChildrenInExportBounds(node)) {
    return bounds;
  }

  var children = getChildren(node);
  for (var i = 0; i < children.length; i++) {
    var child = children[i];
    if (!child
      || child.visible === false
      || child.opacity === 0
      || (hiddenIds && hiddenIds[child.id])) {
      continue;
    }

    var childBounds = computeExportBounds(child, hiddenIds);
    if (childBounds) {
      bounds = unionBounds(bounds, childBounds);
    }
  }

  return bounds;
}

function collectHiddenNodeIds(node, hiddenDescendantPaths) {
  var ids = {};
  if (!node || !hiddenDescendantPaths) {
    return ids;
  }

  var childLists = new Map();
  for (var i = 0; i < hiddenDescendantPaths.length; i++) {
    var target = findNodeByChildPath(node, hiddenDescendantPaths[i],childLists);
    if (target && target.id) {
      ids[target.id] = true;
    }
  }

  return ids;
}

function resolveExportBounds(node, hiddenIds, pngSize, scale) {
  var computed = computeExportBounds(node, hiddenIds);
  if (!computed) {
    return null;
  }

  if (!pngSize || !(scale > 0)) {
    return { bounds: computed, exact: false };
  }

  var tolerance = 2 * Math.max(1, scale);
  var expectedWidth = computed.width * scale;
  var expectedHeight = computed.height * scale;
  if (Math.abs(pngSize.width - expectedWidth) <= tolerance
    && Math.abs(pngSize.height - expectedHeight) <= tolerance) {
    return { bounds: computed, exact: true };
  }

  // 计算范围与 PNG 不一致时，围绕已计算的可见内容范围对称补齐/收缩。
  // 阴影偏移不对称时会有几像素误差，用 exportBoundsExact=false 标记。
  var targetWidth = pngSize.width / scale;
  var targetHeight = pngSize.height / scale;
  var extraWidth = targetWidth - computed.width;
  var extraHeight = targetHeight - computed.height;
  return {
    bounds: {
      x: computed.x - extraWidth * 0.5,
      y: computed.y - extraHeight * 0.5,
      width: targetWidth,
      height: targetHeight
    },
    exact: false
  };
}

/** 替换图片沿用目标布局，把素材实际导出边界映射过来，保留外部阴影的偏移和尺寸。 */
function replacementExportBounds(source,target,pngSize,scale) {
  var from = getRootBounds(source), to = getRootBounds(target);
  var render = resolveExportBounds(source,{},pngSize,scale);
  if (!from || !to || !render) throw new Error("Replacement bounds unavailable.");
  var sx = to.width/from.width, sy = to.height/from.height, b = render.bounds;
  return {exact:render.exact,bounds:{
    x:to.x+(b.x-from.x)*sx, y:to.y+(b.y-from.y)*sy,
    width:b.width*sx, height:b.height*sy
  }};
}

function normalizeBounds(bounds) {
  if (!bounds || bounds.width <= 0.01 || bounds.height <= 0.01) {
    return null;
  }

  return {
    x: bounds.x,
    y: bounds.y,
    width: Math.max(1, bounds.width),
    height: Math.max(1, bounds.height)
  };
}
