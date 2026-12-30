function createLayerDto(rootBounds, node, bounds, imagePath, siblingIndex, exportInfo, pngSize, rootNodeId, hiddenIds) {
  var text = createTextDto(node);
  var layoutBounds = text ? getTextLayoutBounds(node, bounds) : bounds;
  var nodeLayoutBounds = getRootBounds(node) || layoutBounds;
  var result = {
    nodeId: node.id,
    nodeName: node.name || "Layer",
    type: node.type || "UNKNOWN",
    kind: text ? "text" : "image",
    image: imagePath,
    text: text,
    bounds: layoutBounds,
    // 节点自身布局边界（不含阴影/effects），用于背景模糊的裁剪形状。
    layoutBounds: nodeLayoutBounds,
    siblingIndex: siblingIndex
  };

  // layout bounds 用于可编辑文本；exportBounds 是 PNG 实际画布，用于图片放置。
  if (exportInfo) {
    result.exportBounds = exportInfo.bounds;
    result.exportBoundsExact = exportInfo.exact;
  }

  if (pngSize) {
    result.textureWidth = pngSize.width;
    result.textureHeight = pngSize.height;
  }

  var blurNode = node.id === rootNodeId ? null : findBackgroundBlurNode(node, hiddenIds);
  var blurEffect = getBackgroundBlurEffect(blurNode);
  if (blurEffect) {
    result.backgroundBlur = {
      radius: readNumberValue(blurEffect.radius),
      cornerRadius: readCornerRadii(blurNode),
      backdropNodeId: rootNodeId || "",
      bounds: getRootBounds(blurNode) || nodeLayoutBounds
    };
    // 纯色玻璃的填充透明度不等于形状覆盖率。消费端可据此还原抗锯齿边缘。
    var fills = Array.isArray(blurNode.fills) ? blurNode.fills.filter(function (p) { return p.visible !== false; }) : [];
    if (blurNode === node && fills.length === 1 && fills[0].type === "SOLID") {
      var alpha = (typeof node.opacity === "number" ? node.opacity : 1) *
        (typeof fills[0].opacity === "number" ? fills[0].opacity : 1);
      if (alpha > 0 && alpha <= 1) result.backgroundBlur.coverageAlpha = alpha;
    }
  }

  return result;
}

function createTextDto(node) {
  if (!node || node.type !== "TEXT" || typeof node.characters !== "string" || node.characters.length === 0) {
    return null;
  }

  var fontSize = readNumberValue(node.fontSize);
  var fontName = readFontName(node.fontName);
  var mixedStyles = hasMixedTextStyles(node);
  var colorResult = getSolidTextColor(node);
  var unsupportedVisuals = colorResult.unsupported
    || hasVisiblePaints(node.strokes)
    || hasEffects(node);

  return {
    characters: node.characters,
    fontFamily: fontName.family,
    fontStyleName: fontName.style,
    fontPostScriptName: "",
    fontWeight: inferFontWeight(fontName.style),
    fontSize: fontSize,
    lineHeightPx: readLineHeightPx(node.lineHeight, fontSize),
    letterSpacing: readLetterSpacing(node.letterSpacing, fontSize),
    color: colorResult.color,
    horizontalAlign: readStringValue(node.textAlignHorizontal),
    verticalAlign: readStringValue(node.textAlignVertical),
    autoResize: node.textAutoResize || "",
    hasMixedStyles: mixedStyles,
    hasUnsupportedVisuals: unsupportedVisuals
  };
}

function getTextLayoutBounds(node, fallbackBounds) {
  return normalizeBounds(node && (node.absoluteBoundingBox || node.absoluteRenderBounds)) || fallbackBounds;
}

function getBackgroundBlurEffect(node) {
  var effects = node && Array.isArray(node.effects) ? node.effects : [];
  for (var i = 0; i < effects.length; i++) {
    var effect = effects[i];
    if (effect && effect.visible !== false && effect.type === "BACKGROUND_BLUR") {
      return effect;
    }
  }

  return null;
}

// 背景模糊可能挂在卡片的子层（例如边框层）上，需要递归查找。
function findBackgroundBlurNode(node, excluded) {
  if (!node || node.visible === false || (excluded && excluded[node.id])) {
    return null;
  }

  if (getBackgroundBlurEffect(node)) {
    return node;
  }

  var children = getChildren(node);
  for (var i = 0; i < children.length; i++) {
    var found = findBackgroundBlurNode(children[i], excluded);
    if (found) {
      return found;
    }
  }

  return null;
}

function readCornerRadii(node) {
  if (!node) {
    return { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 };
  }

  if (isMixedValue(node.cornerRadius)) {
    return {
      topLeft: readNumberValue(node.topLeftRadius),
      topRight: readNumberValue(node.topRightRadius),
      bottomRight: readNumberValue(node.bottomRightRadius),
      bottomLeft: readNumberValue(node.bottomLeftRadius)
    };
  }

  var radius = readNumberValue(node.cornerRadius);
  return {
    topLeft: radius,
    topRight: radius,
    bottomRight: radius,
    bottomLeft: radius
  };
}

function collectPaintBlendModes(paints) {
  var result = [];
  if (!Array.isArray(paints)) {
    return result;
  }

  for (var i = 0; i < paints.length; i++) {
    var paint = paints[i];
    if (paint && paint.visible !== false && paint.blendMode && paint.blendMode !== "NORMAL") {
      result.push(paint.blendMode);
    }
  }

  return result;
}

/** 复用节点树里已经读取的效果、画笔和边界，按绘制顺序保留非普通混合及可见效果。 */
function appendEffectDiagnostic(node,item,results) {
  var effects = item.effects || [];
  var visibleEffects = [];
  for (var e = 0; e < effects.length; e++) {
    var effect = effects[e];
    if (effect && effect.visible !== false) {
      visibleEffects.push({
        type: effect.type,
        radius: effect.radius,
        offset: effect.offset,
        visible: effect.visible
      });
    }
  }

  var blendMode = typeof item.blendMode === "string" ? item.blendMode : "";
  var fillBlendModes = collectPaintBlendModes(item.fills);
  var strokeBlendModes = collectPaintBlendModes(node.strokes);
  var hasNonNormalBlend = blendMode
    && blendMode !== "NORMAL"
    && blendMode !== "PASS_THROUGH";
  if (visibleEffects.length > 0
    || hasNonNormalBlend
    || fillBlendModes.length > 0
    || strokeBlendModes.length > 0) {
    results.push({
      nodeId: item.id,
      nodeName: node.name,
      nodeType: item.type,
      parentId: node.parent ? node.parent.id : "",
      bounds: item.bounds,
      blendMode: blendMode,
      effects: visibleEffects,
      fillBlendModes: fillBlendModes,
      strokeBlendModes: strokeBlendModes,
      cornerRadius: readCornerRadii(node)
    });
  }
}

// 导出背景模糊节点时临时关闭 blur；否则失去背景后边框/半透明区域会被渲染成深色。
function disableBackgroundBlurEffects(node) {
  if (!node) {
    return;
  }

  try {
    var effects = node.effects;
    if (Array.isArray(effects)) {
      var changed = false;
      var next = [];
      for (var i = 0; i < effects.length; i++) {
        var effect = effects[i];
        if (effect && effect.type === "BACKGROUND_BLUR") {
          next.push({
            type: effect.type,
            radius: effect.radius,
            visible: false
          });
          changed = true;
        } else {
          next.push(effect);
        }
      }

      if (changed) {
        node.effects = next;
      }
    }
  } catch (error) {
    // 某些实例节点的 effects 只读；保留原样，导入端会在诊断中提示。
  }

  var children = getChildren(node);
  for (var i = 0; i < children.length; i++) {
    disableBackgroundBlurEffects(children[i]);
  }
}

function hasMixedTextStyles(node) {
  if (isMixedValue(node.fontName)
    || isMixedValue(node.textStyleId)
    || isMixedValue(node.fillStyleId)
    || isMixedValue(node.fontWeight)
    || isMixedValue(node.textCase)
    || isMixedValue(node.textDecoration)
    || isMixedValue(node.hyperlink)
    || isMixedValue(node.fontSize)
    || isMixedValue(node.lineHeight)
    || isMixedValue(node.letterSpacing)
    || isMixedValue(node.textAlignHorizontal)
    || isMixedValue(node.textAlignVertical)
    || isMixedValue(node.fills)
    || isMixedValue(node.strokes)) {
    return true;
  }

  var overrides = node && Array.isArray(node.characterStyleOverrides)
    ? node.characterStyleOverrides
    : [];
  for (var i = 0; i < overrides.length; i++) {
    if (Number(overrides[i]) !== 0) {
      return true;
    }
  }

  var table = node && node.styleOverrideTable;
  return !!table && Object.keys(table).length > 0;
}

function readFontName(value) {
  if (isMixedValue(value) || !value || typeof value !== "object") {
    return { family: "", style: "" };
  }

  return {
    family: value.family || "",
    style: value.style || ""
  };
}

function readNumberValue(value) {
  if (isMixedValue(value)) {
    return 0;
  }

  var number = Number(value);
  return isFinite(number) ? number : 0;
}

function readStringValue(value) {
  if (isMixedValue(value) || value == null) {
    return "";
  }

  return String(value);
}

function readLineHeightPx(value, fontSize) {
  if (isMixedValue(value) || !value || typeof value !== "object") {
    return 0;
  }

  var amount = Number(value.value);
  if (!isFinite(amount)) {
    return 0;
  }

  if (value.unit === "PIXELS") {
    return amount;
  }

  if (value.unit === "PERCENT") {
    return fontSize * amount / 100;
  }

  return 0;
}

function readLetterSpacing(value, fontSize) {
  if (isMixedValue(value) || !value || typeof value !== "object") {
    return 0;
  }

  var amount = Number(value.value);
  if (!isFinite(amount)) {
    return 0;
  }

  if (value.unit === "PIXELS") {
    return amount;
  }

  if (value.unit === "PERCENT") {
    return fontSize * amount / 100;
  }

  return 0;
}

function inferFontWeight(style) {
  var normalized = String(style || "").toLowerCase().replace(/[\s_-]+/g, "");
  // 部分中文字体用 700W 或 W700 表示粗细，不能按默认的 Regular 处理。
  var numeric = /^(?:w([1-9]00)|([1-9]00)w?)$/.exec(normalized);
  if (numeric) return Number(numeric[1] || numeric[2]);
  if (normalized.indexOf("thin") >= 0 || normalized.indexOf("hairline") >= 0) {
    return 100;
  }

  if (normalized.indexOf("extralight") >= 0 || normalized.indexOf("ultralight") >= 0) {
    return 200;
  }

  if (normalized.indexOf("light") >= 0) {
    return 300;
  }

  if (normalized.indexOf("medium") >= 0) {
    return 500;
  }

  if (normalized.indexOf("semibold") >= 0 || normalized.indexOf("demibold") >= 0) {
    return 600;
  }

  if (normalized.indexOf("extrabold") >= 0 || normalized.indexOf("ultrabold") >= 0) {
    return 800;
  }

  if (normalized.indexOf("black") >= 0 || normalized.indexOf("heavy") >= 0) {
    return 900;
  }

  if (normalized.indexOf("bold") >= 0) {
    return 700;
  }

  return 400;
}

function isMixedValue(value) {
  return typeof figma !== "undefined" && value === figma.mixed;
}

function getSolidTextColor(node) {
  var result = {
    color: { r: 1, g: 1, b: 1, a: 1 },
    unsupported: false
  };

  var fills = node && Array.isArray(node.fills) ? node.fills : [];
  var visibleCount = 0;
  var foundColor = false;
  for (var i = 0; i < fills.length; i++) {
    var fill = fills[i];
    if (!fill || fill.visible === false) {
      continue;
    }

    visibleCount++;
    if (fill.type !== "SOLID" || !fill.color) {
      result.unsupported = true;
      continue;
    }

    if (!foundColor) {
      var fillOpacity = typeof fill.opacity === "number" ? fill.opacity : 1;
      var nodeOpacity = typeof node.opacity === "number" ? node.opacity : 1;
      result.color = {
        r: clampNumber(fill.color.r, 1, 0, 1),
        g: clampNumber(fill.color.g, 1, 0, 1),
        b: clampNumber(fill.color.b, 1, 0, 1),
        a: clampNumber(fillOpacity * nodeOpacity, 1, 0, 1)
      };
      foundColor = true;
    }
  }

  result.unsupported = result.unsupported || !foundColor || visibleCount > 1;
  return result;
}
