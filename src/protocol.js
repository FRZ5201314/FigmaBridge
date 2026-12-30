import { assetChunks } from "./asset-chunks.js";

// 仅以下节点级模式交付独立的普通 RGBA 切图，填充级混合仍由设计端光栅化。
var layerBlendModes = ["MULTIPLY","SCREEN","OVERLAY","DARKEN","LIGHTEN","HARD_LIGHT","SOFT_LIGHT","DIFFERENCE","EXCLUSION","COLOR_DODGE","COLOR_BURN","LINEAR_BURN","LINEAR_DODGE"];

/** 校验设计包结构和包内引用。实际 PNG 解码由消费端执行。 */
export function validateDesign(pkg) {
  return checkDesignStructure(pkg,isDesignPng);
}

// PNG 标识可能横跨多个网络块，最多读取签名所需的字符。
function isDesignPng(asset) {
  var parts = assetChunks(asset), signature = "iVBORw0KGgo";
  var prefix = parts ? "" : asset.dataBase64;
  if (parts) {
    for (var i = 0; i < parts.length && prefix.length < signature.length; i++)
      prefix += parts.read(i,signature.length-prefix.length);
  }
  return typeof prefix === "string" && prefix.indexOf(signature) === 0;
}

// 沙箱可在分批发送前核对 PNG。公开入口只接受带真实图片的完整设计包。
function checkDesignStructure(pkg,png) {
  function requireField(ok, message) {
    if (!ok) throw new Error("Invalid design: " + message);
  }
  function string(value) { return typeof value === "string" && value.trim().length > 0; }
  function checkRect(bounds) {
    requireField(bounds && [bounds.x,bounds.y,bounds.width,bounds.height].every(Number.isFinite) &&
      bounds.width > 0.01 && bounds.height > 0.01, "bounds");
  }
  requireField(pkg && pkg.format === "figma-bridge.design" && pkg.version === 1 &&
    pkg.schemaVersion === undefined && pkg.manifest === undefined, "format/version");
  var design = pkg.design, source = pkg.source;
  requireField(string(pkg.exportedAt) && source && string(source.documentId) && string(source.pageId) &&
    string(source.nodeId) && design && source.nodeId === design.selectedNodeId &&
    typeof design.selectedNodeName === "string" && string(design.selectedNodeType), "source");
  requireField(pkg.applyRootOpacity === undefined || typeof pkg.applyRootOpacity === "boolean", "alpha mode");
  checkRect(design.rootBounds);
  requireField(Number.isFinite(design.imageScale) && design.imageScale >= 0.01 && design.imageScale <= 4, "scale");
  requireField(Array.isArray(pkg.nodes) && pkg.nodes.length > 0 && pkg.nodes.length <= 10000, "tree size");
  var tree = new Map(), nodes = new Set(), paths = new Set(), layers = new Set();
  pkg.nodes.forEach(function (node, i) {
    requireField(node && string(node.id) && !nodes.has(node.id) && string(node.type) &&
      typeof node.name === "string" && typeof node.visible === "boolean" &&
      (i === 0 ? node.id === source.nodeId && node.parentId === "" : nodes.has(node.parentId)), "node or parent");
    if (node.opacity !== undefined)
      requireField(Number.isFinite(node.opacity) && node.opacity >= 0 && node.opacity <= 1, "opacity");
    if (node.layout !== undefined || node.layoutItem !== undefined) checkLayout(node,requireField);
    nodes.add(node.id);
    tree.set(node.id,node);
  });
  if (pkg.applyRootOpacity)
    requireField(pkg.nodes[0].opacity !== undefined, "missing root opacity");
  if (pkg.designSystem !== undefined) checkDesignSystem(pkg.designSystem,tree,requireField,string);
  if (pkg.components !== undefined) checkComponents(pkg.components,tree,requireField,string);
  if (pkg.prototype !== undefined) checkPrototype(pkg.prototype,nodes,requireField,string);
  requireField(Array.isArray(pkg.assets) && pkg.assets.length > 0, "assets");
  pkg.assets.forEach(function (asset) {
    requireField(asset && string(asset.path) &&
      /^(reference|(?:layers|states)\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)\.png$/.test(asset.path) &&
      !paths.has(asset.path.toLowerCase()) && asset.mimeType === "image/png" &&
      png(asset), "PNG asset");
    paths.add(asset.path.toLowerCase());
  });
  function image(key) {
    requireField(string(key) && paths.has(key.toLowerCase()), "missing image");
  }
  if (design.referenceImage) image(design.referenceImage);
  requireField(Array.isArray(design.layers) && (design.referenceImage || design.layers.length), "empty design");
  // 路径只引用原始树，不复制组的颜色、名称或透明度。每个组合成一次，不能跨越兄弟层。
  var last = new Map();
  var nested = design.layers.some(function (l) { return l && (l.compositePath !== undefined || l.maskType !== undefined); });
  design.layers.forEach(function (layer, index) {
    requireField(layer && nodes.has(layer.nodeId) && !layers.has(layer.nodeId) &&
      typeof layer.nodeName === "string" && string(layer.type), "layer");
    layers.add(layer.nodeId);
    if (nested) {
      requireField(!layer.ui && !design.recipeVersion && !design.responsive && !design.bakedBackgroundThrough, "composite recipe");
      var path = layer.compositePath === undefined ? [] : layer.compositePath;
      requireField(Array.isArray(path) && path.length <= 8, "composite path");
      var node = tree.get(layer.nodeId);
      if (layer.maskType !== undefined || node.isMask && node.id !== source.nodeId) {
        requireField(node.isMask === true && node.id !== source.nodeId && layer.maskType === node.maskType &&
          ["ALPHA","LUMINANCE","VECTOR"].indexOf(layer.maskType) >= 0 &&
          !layer.blendMode && !layer.backgroundBlur && !layer.backdrop && path.indexOf(node.id) < 0, "composite mask");
      }
      var parent = source.nodeId;
      path.forEach(function (id) {
        var group = tree.get(id);
        requireField(group && !group.isMask && group.parentId === parent && (group.type === "GROUP" || group.type === "FRAME") &&
          group.opacity > 0 && (!group.blendMode || group.blendMode === "NORMAL" || group.blendMode === "PASS_THROUGH" ||
          layerBlendModes.indexOf(group.blendMode) >= 0) &&
          (!last.has(id) || (id !== layer.nodeId && last.get(id) === index-1)), "composite group");
        last.set(id,index);
        parent = id;
      });
      requireField(last.size <= 128 && (layer.nodeId === parent ? !path.length || !layer.blendMode :
        tree.get(layer.nodeId).parentId === parent), "composite ancestry");
    }
    if (layer.blendMode !== undefined)
      requireField(layerBlendModes.indexOf(layer.blendMode) >= 0 && layer.backdrop !== "capture", "layer blend mode");
    if (layer.backgroundBlur) {
      var blur = layer.backgroundBlur;
      requireField(Number.isFinite(blur.radius) && blur.radius >= 0, "blur radius");
      if (blur.coverageAlpha !== undefined)
        requireField(Number.isFinite(blur.coverageAlpha) && blur.coverageAlpha > 0 && blur.coverageAlpha <= 1, "blur coverage");
    }
    if (layer.backdrop !== undefined) {
      requireField(layer.backdrop === "capture" || layer.backdrop === "separate", "backdrop");
      requireField(layer.backdrop !== "capture" || !layer.backgroundBlur, "duplicate blur");
    }
    checkRect(layer.bounds);
    if (layer.exportBounds) checkRect(layer.exportBounds);
    image(layer.image);
    if (layer.ui) {
      requireField(["image","button","toggle","slider","scroll"].indexOf(layer.ui.role) >= 0, "role");
      if (layer.ui.stateImage) image(layer.ui.stateImage);
    }
  });
  // 缺省数值在部分消费端会反序列化为 0，禁止隐式解释分层全透明。
  if (pkg.nodes[0].opacity === 0 && layers.size && !layers.has(source.nodeId))
    requireField(pkg.applyRootOpacity === true, "zero root opacity");
  return pkg;
}

/** 目标分类必须与返回的树一致。无目标的媒体控制作用于自身，空跳转则需要复核。 */
function checkPrototype(data,nodes,check,string) {
  check(data && Array.isArray(data.reactions),"prototype");
  var count = 0;
  function actions(list,depth) {
    check(depth <= 8 && Array.isArray(list),"prototype actions");
    count += list.length;
    check(count <= 20000,"prototype action count");
    list.forEach(function (a) {
      check(a && string(a.type) && a.url === undefined && a.variableValue === undefined &&
        a.conditionalBlocks === undefined,"prototype action");
      if (a.type === "NODE" || a.type === "UPDATE_MEDIA_RUNTIME") {
        check(a.destinationId === null || string(a.destinationId),"prototype destination");
        var scope = a.destinationId ? (nodes.has(a.destinationId) ? "inside" : "outside") :
          (a.type === "NODE" ? "missing" : "self");
        check(a.targetScope === scope,"prototype scope");
        if (a.type === "NODE") {
          check(string(a.navigation),"prototype navigation");
          if (a.transition != null) check(string(a.transition.type) &&
            Number.isFinite(a.transition.duration) && a.transition.duration >= 0,"prototype transition");
        }
      } else check(a.targetScope === undefined && a.destinationId === undefined,"unexpected target");
      if (a.type === "CONDITIONAL") {
        check(Array.isArray(a.branches),"prototype branches");
        a.branches.forEach(function (branch) {
          check(branch && typeof branch.hasCondition === "boolean" && branch.condition === undefined,"prototype branch");
          actions(branch.actions,depth+1);
        });
      } else check(a.branches === undefined,"unexpected branches");
    });
  }
  data.reactions.forEach(function (reaction) {
    check(reaction && nodes.has(reaction.nodeId) &&
      (reaction.trigger === null || reaction.trigger && string(reaction.trigger.type)),"prototype source");
    actions(reaction.actions,0);
  });
}

/** 组件定义可来自库，实例覆盖和暴露子实例只能指向本次树内的真实后代。 */
function checkComponents(data,tree,check,string) {
  check(data && Array.isArray(data.definitions) && Array.isArray(data.usages) &&
    Array.isArray(data.references),"components");
  var definitions = new Map(), seen = new Set();
  function properties(items,key) {
    var names = new Set();
    check(Array.isArray(items),"component properties");
    items.forEach(function (p) {
      check(p && string(p.name) && string(p.type) && !names.has(p.name),"component property name");
      names.add(p.name);
      check(typeof p[key] === (p.type === "BOOLEAN" ? "boolean" : "string") && p.truncated !== true,"component property value");
      if (p.variantOptions !== undefined)
        check(p.type === "VARIANT" && Array.isArray(p.variantOptions) &&
          p.variantOptions.every(function (v) { return typeof v === "string"; }),"variant options");
    });
  }
  data.definitions.forEach(function (d) {
    check(d && string(d.id) && !definitions.has(d.id) && typeof d.name === "string" &&
      (d.type === "COMPONENT" || d.type === "COMPONENT_SET"),"component definition");
    definitions.set(d.id,d);
    if (d.unresolved !== true) properties(d.properties,"defaultValue");
  });
  data.usages.forEach(function (u) {
    var node = u && tree.get(u.nodeId);
    check(node && ["INSTANCE","COMPONENT","COMPONENT_SET"].indexOf(node.type) >= 0 &&
      !seen.has(u.nodeId),"component usage");
    seen.add(u.nodeId);
    var owner = definitions.get(u.definitionId);
    if (u.unresolved !== true) {
      check(owner && (node.type === "COMPONENT_SET" ? node.id === owner.id :
        string(u.componentId) && (owner.type === "COMPONENT_SET" || u.componentId === owner.id) &&
        (node.type !== "COMPONENT" || node.id === u.componentId)),"component owner");
    } else check(u.definitionId === undefined,"unresolved component");
    if (node.type !== "INSTANCE") {
      check(u.properties === undefined && u.overrides === undefined && u.exposedIds === undefined,"instance fields");
      return;
    }
    function belongs(id) {
      var target = tree.get(id);
      while (target && target.id !== node.id) target = tree.get(target.parentId);
      return !!target;
    }
    if (u.propertiesUnavailable !== true) properties(u.properties,"value");
    else check(u.properties === undefined,"unavailable properties");
    if (u.overridesUnavailable !== true) {
      check(Array.isArray(u.overrides) && Number.isInteger(u.omittedOverrides) && u.omittedOverrides >= 0,"instance overrides");
      u.overrides.forEach(function (entry) {
        check(entry && belongs(entry.nodeId) && Array.isArray(entry.fields) && entry.fields.every(string),"override target");
      });
    } else check(u.overrides === undefined,"unavailable overrides");
    if (u.exposedUnavailable !== true)
      check(Array.isArray(u.exposedIds) && u.exposedIds.every(function (id) {
        return id !== node.id && belongs(id) && tree.get(id).type === "INSTANCE";
      }),"exposed instance");
    else check(u.exposedIds === undefined,"unavailable exposed instances");
  });
  data.references.forEach(function (ref) {
    check(ref && tree.has(ref.nodeId) && string(ref.name) &&
      ["characters","visible","mainComponent"].indexOf(ref.field) >= 0,"component property reference");
  });
}

/** 保留负间距、零和空限制。网格轨道按容器声明检查，不推断缺失的尺寸规则。 */
function checkLayout(node,check) {
  var layout = node.layout, item = node.layoutItem;
  if (layout !== undefined) {
    check(layout && typeof layout === "object" && !Array.isArray(layout),"layout");
    ["gap","top","right","bottom","left","counterAxisSpacing","gridRowGap","gridColumnGap"].forEach(function (key) {
      check(layout[key] == null || Number.isFinite(layout[key]),"layout spacing");
    });
  }
  if (item !== undefined) {
    check(item && typeof item === "object" && !Array.isArray(item),"layout item");
    ["layoutSizingHorizontal","layoutSizingVertical"].forEach(function (key) {
      check(item[key] === undefined || ["FIXED","HUG","FILL"].indexOf(item[key]) >= 0,"layout sizing");
    });
    ["minWidth","maxWidth","minHeight","maxHeight","layoutGrow"].forEach(function (key) {
      check(item[key] == null || (Number.isFinite(item[key]) && item[key] >= 0),"layout limit");
    });
    check(item.layoutPositioning === undefined || ["AUTO","ABSOLUTE"].indexOf(item.layoutPositioning) >= 0,"layout positioning");
  }
  ["gridRow","gridColumn"].forEach(function (axis) {
    if (layout && layout.mode === "GRID") {
      var count = layout[axis+"Count"], tracks = layout[axis+"Sizes"];
      check(count === undefined || (Number.isInteger(count) && count > 0),"grid count");
      if (tracks !== undefined) {
        check(Array.isArray(tracks) && (count === undefined || tracks.length === count),"grid tracks");
        tracks.forEach(function (track) {
          check(track && ["FIXED","FLEX","HUG"].indexOf(track.type) >= 0 &&
            (track.value === undefined ? track.type !== "FIXED" : Number.isFinite(track.value) && track.value >= 0),"grid track");
        });
      }
    }
    if (item) {
      var start = item[axis+"AnchorIndex"], span = item[axis+"Span"];
      check(start === undefined || (Number.isInteger(start) && start >= 0),"grid start");
      check(span === undefined || (Number.isInteger(span) && span > 0),"grid span");
    }
  });
}

// 边界允许在字符串末端，不能落在 UTF-16 代理对之间。
function textBoundary(text,index) {
  return !(text.charCodeAt(index-1) >= 0xd800 && text.charCodeAt(index-1) <= 0xdbff &&
    text.charCodeAt(index) >= 0xdc00 && text.charCodeAt(index) <= 0xdfff);
}

function completeTextRanges(runs,text) {
  var end = 0;
  for (var i = 0; i < runs.length; i++) {
    var run = runs[i];
    if (!run || run.start !== end || !Number.isInteger(run.end) || run.end <= end ||
        run.end > text.length || !textBoundary(text,run.end)) return false;
    end = run.end;
  }
  return end === text.length;
}

/** 先建立引用索引，再检查别名与节点绑定。校验时不递归展开别名，也不加载外部库。 */
function checkDesignSystem(system,nodes,check,string) {
  function index(items) {
    check(Array.isArray(items) && items.length <= 512,"design resources");
    var map = new Map();
    items.forEach(function (item) {
      check(item && string(item.id) && !map.has(item.id) &&
        (item.unresolved === true || typeof item.name === "string"),"design resource id");
      map.set(item.id,item);
    });
    return map;
  }
  function typed(value,type) {
    if (type === "FLOAT") return Number.isFinite(value);
    if (type === "STRING") return typeof value === "string";
    if (type === "BOOLEAN") return typeof value === "boolean";
    return type === "COLOR" && value && [value.r,value.g,value.b,value.a === undefined ? 1 : value.a]
      .every(function (v) { return Number.isFinite(v) && v >= 0 && v <= 1; });
  }
  check(system && Array.isArray(system.usages),"design system");
  var styles = index(system.styles), variables = index(system.variables), collections = index(system.collections);
  var modes = new Map();
  collections.forEach(function (collection) {
    if (collection.unresolved === true) return;
    var ids = new Set();
    check(Array.isArray(collection.modes),"variable modes");
    collection.modes.forEach(function (mode) {
      check(mode && string(mode.modeId) && !ids.has(mode.modeId) && typeof mode.name === "string","variable mode");
      ids.add(mode.modeId);
    });
    check(ids.has(collection.defaultModeId),"default mode");
    modes.set(collection.id,ids);
  });
  variables.forEach(function (variable) {
    if (variable.unresolved === true) return;
    var type = variable.resolvedType, values = variable.valuesByMode, ids = modes.get(variable.collectionId);
    check(collections.has(variable.collectionId) && ["COLOR","FLOAT","BOOLEAN","STRING"].indexOf(type) >= 0 &&
      values && typeof values === "object" && !Array.isArray(values),"variable definition");
    Object.keys(values).forEach(function (id) {
      var value = values[id];
      check(string(id) && (!ids || ids.has(id)),"variable mode id");
      if (value && value.type === "VARIABLE_ALIAS") {
        var target = variables.get(value.id);
        check(target && (target.unresolved === true || target.resolvedType === type),"variable alias");
      } else check(typed(value,type),"variable value");
    });
  });
  var styleTypes = {fill:"PAINT",stroke:"PAINT",grid:"GRID",effect:"EFFECT",text:"TEXT"};
  var seen = new Set(), count = 0, runCount = 0;
  system.usages.forEach(function (usage) {
    check(usage && nodes.has(usage.nodeId) && !seen.has(usage.nodeId) &&
      Array.isArray(usage.styles) && Array.isArray(usage.bindings),"design usage");
    seen.add(usage.nodeId);
    var used = new Set(), fields = new Set();
    function useStyle(id,field) {
      var style = styles.get(id);
      check(style && (style.unresolved === true || style.type === styleTypes[field]),"style reference");
      used.add(id);
    }
    usage.styles.forEach(function (ref) {
      check(ref && Object.prototype.hasOwnProperty.call(styleTypes,ref.field) && !fields.has(ref.field),"style field");
      fields.add(ref.field);
      if (ref.mixed === true) check(ref.id === undefined,"mixed style reference");
      else useStyle(ref.id,ref.field);
    });
    // 设计包必须完整覆盖原文。截断标记仅允许出现在详情响应中。
    var node = nodes.get(usage.nodeId), runs = usage.textRuns;
    check(usage.textRunsTruncated === undefined && (usage.textRunsUnavailable === undefined ||
      (usage.textRunsUnavailable === true && node.type === "TEXT" && runs === undefined)),"text run availability");
    if (runs !== undefined) {
      var text = node.text && node.text.characters;
      check(node.type === "TEXT" && typeof text === "string" && Array.isArray(runs) && runs.length,"text runs");
      runCount += runs.length;
      check(runCount <= 20000 && completeTextRanges(runs,text),"text run ranges");
      runs.forEach(function (run) {
        check(run.characters === undefined && run.hyperlink === undefined &&
          (run.hasLink === undefined || typeof run.hasLink === "boolean") &&
          (run.fontName === undefined || (run.fontName && string(run.fontName.family) && string(run.fontName.style))) &&
          (run.fontSize === undefined || (Number.isFinite(run.fontSize) && run.fontSize > 0)) &&
          (run.fontWeight === undefined || Number.isFinite(run.fontWeight)),"text run properties");
        if (run.textStyleId !== undefined) useStyle(run.textStyleId,"text");
        if (run.fillStyleId !== undefined) useStyle(run.fillStyleId,"fill");
        if (run.fills !== undefined) check(Array.isArray(run.fills) && run.fills.every(function (paint) {
          return paint && string(paint.type) && (paint.type !== "SOLID" || typed(paint.color,"COLOR")) &&
            (paint.visible === undefined || typeof paint.visible === "boolean") && (paint.opacity === undefined ||
              (Number.isFinite(paint.opacity) && paint.opacity >= 0 && paint.opacity <= 1));
        }),"text run paints");
      });
    }
    count += usage.bindings.length;
    check(count <= 20000,"binding count");
    usage.bindings.forEach(function (binding) {
      check(binding && string(binding.field) && variables.has(binding.id) &&
        (binding.styleId === undefined || used.has(binding.styleId)),"variable reference");
      check(binding.runIndex === undefined || (runs && Number.isInteger(binding.runIndex) &&
        binding.runIndex >= 0 && binding.runIndex < runs.length && binding.styleId === undefined),"binding text run");
      var variable = variables.get(binding.id), ids = modes.get(variable.collectionId);
      check(binding.modeId === undefined || (string(binding.modeId) && (!ids || ids.has(binding.modeId))),"binding mode");
      check(binding.unresolved === true ? binding.value === undefined :
        variable.unresolved !== true && typed(binding.value,variable.resolvedType),"resolved value");
    });
  });
}
