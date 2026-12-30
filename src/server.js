#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { validateDesign } from "./protocol.js";
import { locate, parseSource, uniqueSource } from "./ids.js";
import { Bridge } from "./bridge.js";
import { run } from "./service.js";
import { analyzeScreen, recipeSchema } from "./semantic.js";
import { resolveDocument } from "./document.js";
import { readFontSummary } from "./font-preflight.js";
import { readImageSummary } from "./image-preflight.js";
import { planCreatedLayers } from "./create-spec.js";
import { readDesignFile, readDeltaFile } from "./design-files.js";
import { compareDesigns } from "./design-comparison.js";
import { createDesignDelta, restoreDesignDelta } from "./design-delta.js";
import { BUILD_VERSION as VERSION } from "./build-info.js";

const bridge = new Bridge({ version: VERSION });

function text(value) {
  let payload = value;
  if (payload === undefined) {
    payload = null;
  }

  return {
    type: "text",
    text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2),
  };
}

function ok(value, extraContent = []) {
  return { content: [text(value), ...extraContent] };
}

function fail(error) {
  return {
    content: [text(`Error: ${error && error.message ? error.message : String(error)}`)],
    isError: true,
  };
}

function withErrors(handler) {
  return async (args, extra) => {
    try {
      return await handler(args, extra);
    } catch (error) {
      return fail(error);
    }
  };
}

// 每个 stdio 连接单独协商 MCP 协议，共享 Bridge 中的排队、配对和任务。
function createServer() {
const server = new McpServer({ name: "figmabridge", version: VERSION });
const clientIdSchema = z
  .string()
  .optional()
  .describe("Figma plugin client id. Omit when exactly one plugin is connected.");
const includeDesignSystem = z.boolean().default(false).describe(
  "Include text runs, referenced styles, variable collections, values for all modes and resolved bindings.");
const includeComponents = z.boolean().default(false).describe(
  "Include component property definitions, instance values and direct overrides within the returned subtree.");
const includePrototype = z.boolean().default(false).describe(
  "Include prototype triggers, ordered actions and target scopes. External URLs and expressions are omitted.");

// 旧插件可能忽略新参数。显式请求缺少的字段时返回错误，避免保存不完整的包。
function checkMetadata(options,result) {
  if ((options.includeDesignSystem && !result.designSystem) ||
      (options.includeComponents && !result.components) ||
      (options.includePrototype && !result.prototype))
    throw new Error("Requested metadata is missing. Reload the updated plugin and retry.");
}

server.registerTool("figma_status", {
  description:"List connected Figma sessions and capabilities. Pair locally using the CLI.",
  inputSchema:{},
},withErrors(async () => ok({...bridge.getStatus(),designVersions:[1]})));

const packagePath=z.string().min(1).max(4096).describe("Absolute package path returned by figma_export_design on this bridge.");
// 服务只处理自己交付的文件，不接受任意输入目录或写入目标。
function deliveryScope() {
  return {outbox:bridge.defaultOutboxDir,maxBytes:bridge.getStatus().bridge.maxBodyBytes};
}
server.registerTool("figma_compare_designs",{
  description:"Compare two saved packages of the same document, page and root. Read-only, no live plugin required. Returns changed node IDs, kinds and full PNG reuse counts without text or images.",
  inputSchema:z.strictObject({beforePath:packagePath,afterPath:packagePath,
    offset:z.number().int().nonnegative().default(0),limit:z.number().int().min(1).max(500).default(100)})
},withErrors(async ({beforePath,afterPath,offset,limit},{signal})=>{
  const scope=deliveryScope();
  signal.throwIfAborted();
  const before=readDesignFile(beforePath,scope),after=readDesignFile(afterPath,scope);
  return ok(compareDesigns(before,after,{offset,limit}));
}));

server.registerTool("figma_create_delta",{
  description:"Create a separate delta file for two saved exports. Keep the exact baseline. Only new unique PNG files are included. Restore a complete v1 package before import.",
  inputSchema:z.strictObject({beforePath:packagePath,afterPath:packagePath})
},withErrors(async ({beforePath,afterPath},{signal})=>{
  signal.throwIfAborted();
  const scope=deliveryScope();
  const before=readDesignFile(beforePath,scope),after=readDesignFile(afterPath,scope);
  const {delta,summary}=createDesignDelta(before,after,scope);
  const saved=await bridge.writePackageFile(delta,{nodeId:after.source.nodeId,nodeName:after.design.selectedNodeName,delta:true},signal);
  return ok({path:saved.filePath,...summary});
}));

server.registerTool("figma_restore_delta",{
  description:"Validate a saved delta and the exact original baseline, then save a new complete v1 package on this bridge. Leaves both inputs untouched.",
  inputSchema:z.strictObject({beforePath:packagePath,deltaPath:z.string().min(1).max(4096).describe("Path returned by figma_create_delta.")})
},withErrors(async ({beforePath,deltaPath},{signal})=>{
  signal.throwIfAborted();
  const scope=deliveryScope();
  const pkg=restoreDesignDelta(readDesignFile(beforePath,scope),readDeltaFile(deltaPath,scope),scope);
  const saved=await bridge.writePackageFile(pkg,{nodeId:pkg.source.nodeId,nodeName:pkg.design.selectedNodeName},signal);
  return ok({path:saved.filePath,bytes:saved.bytes,source:pkg.source,version:pkg.version,
    nodes:pkg.nodes.length,layers:pkg.design.layers.length,assets:pkg.assets.length});
}));

server.registerTool("figma_get_selection", {
  description:"Read the current selection with native ids, document and page.",
  inputSchema:{ clientId:clientIdSchema },
},withErrors(async ({clientId}) => ok(await bridge.sendPluginCommand(
  bridge.requirePlugin(clientId),{type:"selection",payload:{}},30000))));

const sourceSchema = z.string().trim().min(1).max(2048).describe("Exact F2U-F, F2U-P or F2U-N ID copied from Figma.");
server.registerTool("figma_resolve_id", {
  title: "Locate a copied FigmaBridge ID",
  description:"Resolve one copied file, page or node ID. Keep clientId, documentId and pageId for export.",
  inputSchema:{ id:sourceSchema },
},withErrors(async ({id}) => {
  const found = await locate(bridge,parseSource(id));
  return ok({...found,...resolveDocument(bridge.requirePlugin(found.clientId),found.fileKey)});
}));

// 先读目录，再读取目标页面与候选子树，避免一次返回整份设计稿。
server.registerTool(
  "figma_list_pages",
  {
    title: "List Figma pages",
    description: "Read the current file's page index without loading page contents. Use pageId with list_screens.",
    inputSchema: { clientId: clientIdSchema },
  },
  withErrors(async ({ clientId }) => {
    const client = bridge.requirePlugin(clientId);
    const pages = await bridge.sendPluginCommand(client, { type: "list-pages", payload: {} }, 30000);
    return ok({ ...pages, ...resolveDocument(client, pages.fileKey, pages.documentId) });
  })
);

server.registerTool(
  "figma_get_screen_details",
  {
    title: "Inspect Figma screen layers",
    description: "Read a bounded layer tree. For large trees page through direct children with depth 1 and maxNodes >= 2. Follow nextChildCursor, then inspect subtrees separately.",
    inputSchema: {
      clientId: clientIdSchema,
      nodeId: z.string().min(1),
      depth: z.number().int().min(0).max(10).optional().default(3),
      maxNodes: z.number().int().min(1).max(500).optional().default(100),
      childCursor: z.string().min(1).optional().describe("Exact nextChildCursor for the same node, session and visibility filter. Use depth 1."),
      includeDesignSystem,
      includeComponents,
      includePrototype,
      includeHidden: z.boolean().optional().default(false),
    },
  },
  withErrors(async ({ clientId, ...payload }) => {
    const details = await bridge.sendPluginCommand(
      bridge.requirePlugin(clientId), { type: "get-screen-details", payload }, 60000);
    checkMetadata(payload,details);
    if (payload.childCursor && details.nextChildCursor === undefined)
      throw new Error("Reload the updated plugin to page through child layers.");
    return ok(details);
  })
);

server.registerTool(
  "figma_list_screens",
  {
    title: "List Figma screens",
    description:
      "Find frames, components and instances through sections, groups and component sets. Treat componentSet entries as variants for review. Follow nextCursor while hasMore. Check pageErrors on every response. totalScreens counts this response only. Use node ids for later calls.",
    inputSchema: {
      clientId: clientIdSchema,
      pageId: z.string().optional().describe("Only scan one page by id. Omit to scan all pages."),
      cursor: z.string().optional().describe("Exact nextCursor from the preceding response, keeping the same client, pageId and visibility filter."),
      includeHidden: z.boolean().optional().default(false).describe("Include hidden top-level nodes."),
      maxScreens: z.number().int().min(1).max(500).optional().default(200),
      includeTextDigest: z
        .boolean()
        .optional()
        .default(true)
        .describe("Include a short text digest per screen to help identify it."),
    },
  },
  withErrors(async (args) => {
    const client = bridge.requirePlugin(args.clientId);
    const result = await bridge.sendPluginCommand(
      client,
      {
        type: "list-screens",
        payload: {
          pageId: args.pageId || "",
          cursor: args.cursor || "",
          includeHidden: args.includeHidden === true,
          maxScreens: args.maxScreens || 200,
          includeTextDigest: args.includeTextDigest !== false,
        },
      },
      120000
    );
    return ok(result);
  })
);

server.registerTool(
  "figma_render_screens",
  {
    title: "Render Figma screens",
    description:
      "Render selected Figma node ids to PNG using the plugin's exportAsync. Returns image content plus cached file paths so you can inspect layouts before exporting.",
    inputSchema: {
      clientId: clientIdSchema,
      nodeIds: z.array(z.string()).min(1).max(10).describe("Figma node ids to render."),
      scale: z
        .number()
        .min(0.02)
        .max(2)
        .optional()
        .default(0.25)
        .describe("Export scale. Use 0.15-0.25 for thumbnails; 1 for full size."),
      includeImages: z
        .boolean()
        .optional()
        .default(true)
        .describe("Include PNG image content in the tool result. Disable for very large images."),
    },
  },
  withErrors(async (args) => {
    const client = bridge.requirePlugin(args.clientId);
    const uniqueIds = [...new Set(args.nodeIds)];
    const result = await bridge.sendPluginCommand(
      client,
      {
        type: "render-screens",
        payload: {
          nodeIds: uniqueIds,
          scale: args.scale || 0.25,
        },
      },
      180000
    );

    const screens = [];
    const images = [];
    for (const item of result.items || []) {
      if (!item || !item.pngBase64) {
        continue;
      }

      const bytes = Buffer.from(item.pngBase64, "base64").length;
      const filePath = bridge.writeScreenshot(item.pngBase64, item);
      screens.push({
        nodeId: item.nodeId,
        name: item.name,
        width: item.width,
        height: item.height,
        bytes,
        path: filePath,
      });

      // 单张控制在 4MB 内，避免一次工具返回把模型上下文撑爆。
      if (args.includeImages !== false && bytes <= 4 * 1024 * 1024) {
        images.push({ type: "image", data: item.pngBase64, mimeType: "image/png" });
      }
    }

    return {
      content: [text({ screens }), ...images],
    };
  })
);

server.registerTool("figma_analyze_screen", {
  title: "Suggest UI controls and reusable assets",
  description: "Analyze a Frame up to 10,000 visible nodes and depth 128. Inspect coverage, missing thumbnails, ambiguous matches and state evidence before reusing a recipe. Truncated trees return no recipe. Choose overlay exclusions or a baked background before exporting.",
  inputSchema: { clientId: clientIdSchema, pageId: z.string().min(1), nodeId: z.string().min(1), assetSectionId: z.string().optional() },
}, withErrors(async args => ok(await analyzeScreen(bridge, bridge.requirePlugin(args.clientId), args))));

// 共享导出设置。切图排名、字体与图片引用检查仅由预检入口接收。
const exportInputs = {
    clientId:clientIdSchema, documentId:z.string().min(1), pageId:z.string().min(1), nodeId:z.string().min(1),
    scale:z.number().min(0.01).max(4).default(1),
    includeDesignSystem,
    includeComponents,
    includePrototype,
    mode:z.enum(["markedThenAuto","markedOnly","autoOnly","referenceOnly","noReference"]).default("markedThenAuto"),
    containerStrategy:z.enum(["auto","strict","expand","independent"]).default("auto").describe("Use independent to retain nested visual groups and layer order without a recipe."),
    backdrop:z.enum(["capture","separate"]).default("capture").describe("Capture background blur in the original context, or separate it for runtime processing."),
    frameReference:z.boolean().optional().describe("Render the reference at the original FRAME bounds for pixel comparison. Requires a reference and no excluded backgrounds. Slices retain their full paint."),
    recipe:recipeSchema.optional(), bakeBackgroundThrough:z.string().min(1).optional().describe("After review, composite consecutive non-interactive static rectangle and vector backgrounds through this direct child id.")
};

async function requestExport(type,{clientId,documentId,pageId,nodeId,...options},signal) {
  if (options.frameReference && (options.mode === "noReference" || options.recipe?.exclude?.length))
    throw new Error("A frame reference requires a reference image and no excluded backgrounds.");
  const client = bridge.requirePlugin(clientId);
  const fileKey = client.fileKey;
  uniqueSource(bridge,fileKey);
  const pages = await bridge.sendPluginCommand(client,{type:"list-pages",payload:{}},30000,signal);
  signal.throwIfAborted();
  const identity = resolveDocument(client,pages.fileKey,pages.documentId);
  if (identity.documentId !== documentId || !pages.pages.some(p => p.pageId === pageId))
    throw new Error("Document or page changed. Refresh the index.");
  const result = await bridge.sendPluginCommand(client,{
    type, payload:{fileKey,documentId,pageId,nodeId,options}
  },300000,signal);
  signal.throwIfAborted();
  const source = type === "preflight-export" ? result?.source : result?.package?.source;
  uniqueSource(bridge,fileKey);
  if (client !== bridge.requirePlugin(client.id) || client.fileKey !== fileKey ||
      documentId !== source?.documentId || pageId !== source?.pageId || nodeId !== source?.nodeId)
    throw new Error("Design source changed. No package saved.");
  // 老插件会忽略未知参数，不能将外扩参考图误报成画框内对照。
  if (options.frameReference) {
    const d = result?.package?.design, b = d?.rootBounds;
    const confirmed = type === "preflight-export" ? result?.estimate?.frameReference === true :
      result?.frameReference === true && d?.selectedNodeType === "FRAME" && d.referenceImage &&
      d.rootExportBoundsExact === true && b && d.imageScale === options.scale &&
      ["x","y","width","height"].every(k=>b[k] === d.rootExportBounds?.[k]) &&
      Math.abs(d.referenceTextureWidth-b.width*options.scale)<1 &&
      Math.abs(d.referenceTextureHeight-b.height*options.scale)<1;
    if (!confirmed) throw new Error("Frame reference not confirmed. Check the selected frame and plugin version.");
  }
  return result;
}

// 只转发有限的计数和像素估算。旧插件或不完整回执不能被当作有效预检。
const dimension = z.number().int().positive();
const estimateSchema = z.object({
  frameReference:z.literal(true).optional(),
  nodes:dimension.max(10000),scale:z.number().min(0.01).max(4),reference:z.boolean(),
  layers:z.number().int().nonnegative(),states:z.number().int().nonnegative(),
  assets:dimension,rgbaBytes:dimension,referenceRgbaBytes:z.number().int().nonnegative(),
  largest:z.object({kind:z.enum(["reference","slice","state"]),width:dimension,height:dimension,rgbaBytes:dimension}),
  reduced:z.object({scale:z.number().min(0.01).max(4),rgbaBytes:dimension}).nullable()
});
const sliceRowsSchema = z.array(z.object({
  nodeId:z.string().min(1).max(1024),imageNodeId:z.string().min(1).max(1024),
  kind:z.enum(["slice","state"]),width:dimension,height:dimension,rgbaBytes:dimension,
})).max(10);

/** 核对可选大图列表的来源、顺序与汇总。只转发明确允许的字段。 */
function readTopSlices(rows,data,args) {
  const parsed = sliceRowsSchema.safeParse(rows);
  const count = data.layers + data.states;
  if (!parsed.success || parsed.data.length !== Math.min(count,args.sliceLimit))
    throw new Error("Missing or incomplete slice ranking. Reload the updated plugin.");
  const rules = new Map((args.recipe?.layers || []).map(rule=>[rule.nodeId,rule]));
  const seen = new Set();
  let remaining = data.rgbaBytes-data.referenceRgbaBytes;
  let previous = data.largest.rgbaBytes, states = 0;
  for (const row of parsed.data) {
    const rule = rules.get(row.nodeId);
    const imageNodeId = row.kind === "state" ? rule?.stateId : rule?.sourceId || row.nodeId;
    const key = row.kind + "/" + row.nodeId;
    if (row.imageNodeId !== imageNodeId || seen.has(key) || row.rgbaBytes > previous ||
        row.width*row.height*4 !== row.rgbaBytes)
      throw new Error("Unexpected slice source, order or dimensions.");
    seen.add(key);
    if (row.kind === "state") states++;
    remaining -= row.rgbaBytes;
    previous = row.rgbaBytes;
  }
  const rest = count-parsed.data.length;
  const first = parsed.data[0];
  if (states > data.states || parsed.data.length-states > data.layers ||
      remaining < 4*rest || remaining > previous*rest ||
      (data.largest.kind !== "reference" && (first?.kind !== data.largest.kind ||
        first.width !== data.largest.width || first.height !== data.largest.height)))
    throw new Error("Slice ranking does not match the preflight totals.");
  return parsed.data;
}

server.registerTool("figma_preflight_export", {
  description:"Estimate visible nodes, slice and state images, largest dimensions and total uncompressed RGBA bytes. Optionally check missing fonts and image references in the visible target subtree. No PNG render, file, or export permission required. Metadata flags do not affect the estimate. Compressed size and peak memory are unknown.",
  annotations:{readOnlyHint:true},
  inputSchema:{...exportInputs,
    sliceLimit:z.number().int().min(0).max(10).default(0).describe(
      "Set 1–10 to include estimate.topSlices by RGBA bytes. Excludes the reference. nodeId is the target layer and imageNodeId is the rendered source. Zero omits the list."),
    checkImageReferences:z.boolean().optional().describe(
      "Set true for estimate.imageReferences counts of visible image fills, strokes, unique references, unassigned, unresolved and unreadable items, and affected layers. Excludes external recipe assets. No image bytes, hashes or issue rows. Omit or set false to skip."),
    fontGroupLimit:z.number().int().min(0).max(20).optional().describe(
      "Omit to skip fonts. Set 0 for estimate.fonts counts only, or 1–20 for the most affected missing family/style pairs. Mixed and unnamed missing layers are counted separately. Excludes external recipe assets. Check groupsTruncated and labelTruncated.")},
},withErrors(async (args,{signal})=>{
  const result = await requestExport("preflight-export",args,signal);
  const parsed = estimateSchema.safeParse(result.estimate);
  if (!parsed.success) throw new Error("Missing or invalid preflight. Reload the updated plugin.");
  const data = parsed.data;
  const available = {reference:data.reference,slice:data.layers > 0,state:data.states > 0};
  if (data.scale !== args.scale || data.reference !== (args.mode !== "noReference") ||
      data.layers > data.nodes || data.states > data.layers ||
      data.reference !== (data.referenceRgbaBytes > 0) || data.referenceRgbaBytes > data.largest.rgbaBytes ||
      (data.largest.kind === "reference" && data.referenceRgbaBytes !== data.largest.rgbaBytes) ||
      (data.layers === 0 && data.referenceRgbaBytes !== data.rgbaBytes) ||
      (data.layers > 0 && data.referenceRgbaBytes >= data.rgbaBytes) ||
      (args.mode === "referenceOnly" && data.layers !== 0) ||
      !available[data.largest.kind] ||
      data.assets !== data.layers + data.states + Number(data.reference) ||
      data.largest.rgbaBytes !== data.largest.width * data.largest.height * 4 ||
      data.largest.rgbaBytes > data.rgbaBytes || (data.reduced &&
        (data.reduced.scale >= data.scale || data.reduced.rgbaBytes > data.rgbaBytes)))
    throw new Error("Preflight does not match the requested export settings.");
  if (args.sliceLimit) data.topSlices = readTopSlices(result.estimate.topSlices,data,args);
  if (args.fontGroupLimit !== undefined)
    data.fonts = readFontSummary(result.estimate.fonts,data.nodes,args.fontGroupLimit);
  if (args.checkImageReferences)
    data.imageReferences = readImageSummary(result.estimate.imageReferences,data.nodes);
  const {documentId,pageId,nodeId} = args;
  return ok({source:{documentId,pageId,nodeId},estimate:data});
}));

server.registerTool("figma_export_design", {
  description:"Write one visible design subtree and PNGs to a new local .figdesign.json. Get documentId and pageId first. Use figma_preflight_export to check image counts before rendering.",
  inputSchema:exportInputs,
},withErrors(async (args,{signal}) => {
  const {nodeId} = args;
  const result = await requestExport("export-screen",args,signal);
  const pkg = validateDesign(result.package);
  checkMetadata(args,pkg);
  // 已经失效的调用不能在后台生成一个无人接收的设计包。
  signal.throwIfAborted();
  const saved = await bridge.writePackageFile(pkg,{nodeId,nodeName:pkg.design.selectedNodeName},signal);
  const system = pkg.designSystem;
  return ok({path:saved.filePath,bytes:saved.bytes,source:pkg.source,version:pkg.version,
    frameReference:args.frameReference || undefined,
    reactions:pkg.prototype?.reactions.length,
    components:pkg.components && {definitions:pkg.components.definitions.length,usages:pkg.components.usages.length,
      unresolvedDefinitions:pkg.components.definitions.filter(d=>d.unresolved).length,
      incompleteUsages:pkg.components.usages.filter(u=>u.unresolved || u.propertiesUnavailable ||
        u.overridesUnavailable || u.exposedUnavailable || u.omittedOverrides).length},
    designSystem:system && {variables:system.variables.length,styles:system.styles.length,collections:system.collections.length,
      textRuns:system.usages.reduce((sum,u)=>sum+(u.textRuns?.length||0),0),
      unavailableTextNodes:system.usages.filter(u=>u.textRunsUnavailable).length,
      unresolvedResources:[...system.variables,...system.styles,...system.collections].filter(r=>r.unresolved).length,
      unresolvedBindings:system.usages.reduce((sum,u)=>sum+u.bindings.filter(b=>b.unresolved).length,0),
      mixedStyles:system.usages.reduce((sum,u)=>sum+u.styles.filter(s=>s.mixed).length,0)},
    nodes:pkg.nodes.length,layers:pkg.design.layers.length,assets:pkg.assets.length});
}));

// 工具没有提权入口，真正的授权和原值检查均在 Figma 主线程执行。
const selectedScope = {
  clientId:z.string().min(1), documentId:z.string().min(1),
  pageId:z.string().min(1),nodeId:z.string().min(1)
};
// 读资源目录和改动选区分离。每份审批只能执行一种动作，提交时不接受替换参数。
const resourceId=z.string().min(1).max(512);
const spacing=z.number().int().min(0).max(8192);
const adjustment=z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("layout"),gap:spacing.optional(),left:spacing.optional(),
    top:spacing.optional(),right:spacing.optional(),bottom:spacing.optional()}),
  z.strictObject({kind:z.literal("instance"),sourceId:resourceId,x:spacing,y:spacing}),
  z.strictObject({kind:z.literal("paintStyle"),sourceId:resourceId})
]);
server.registerTool("figma_list_resources",{
  description:"Search visible local components on the active page or local solid paint styles in the current file. Read-only. Match by exact resource ID after reviewing names and sources.",
  inputSchema:z.strictObject({clientId:selectedScope.clientId,documentId:selectedScope.documentId,pageId:selectedScope.pageId,
    kind:z.enum(["component","paintStyle"]),query:z.string().max(160).optional(),
    offset:z.number().int().nonnegative().optional(),limit:z.number().int().min(1).max(100).optional()})
},withErrors(async ({clientId,...payload})=>{
  const client=bridge.requirePlugin(clientId);
  uniqueSource(bridge,client.fileKey);
  return ok(await bridge.sendPluginCommand(client,{type:"list-resources",payload},30000));
}));
server.registerTool("figma_preview_adjust",{
  description:"Review one change to the exact current selection without writing. Adjust fixed auto layout gap or padding, append a local component instance at x,y in an ordinary frame, or link a local paint style to an unbound solid rectangle. Use IDs from figma_list_resources.",
  inputSchema:z.strictObject({...selectedScope,change:adjustment})
},withErrors(async ({clientId,...payload})=>{
  if (payload.change.kind==="layout" && Object.keys(payload.change).length===1)
    throw new Error("Choose at least one spacing field.");
  const client=bridge.requirePlugin(clientId);
  uniqueSource(bridge,client.fileKey);
  return ok(await bridge.sendPluginCommand(client,{type:"preview-adjust",payload},30000));
}));
server.registerTool("figma_apply_adjust",{
  description:"Apply one exact adjustment within 120 seconds after explicit user permission and approval in Figma. On interruption, inspect the selection before retrying.",
  inputSchema:z.strictObject({clientId:selectedScope.clientId,planId:z.string().min(1).max(180)})
},withErrors(async ({clientId,planId})=>{
  const client=bridge.requirePlugin(clientId);
  uniqueSource(bridge,client.fileKey);
  return ok(await bridge.sendPluginCommand(client,{type:"apply-adjust",payload:{planId}},60000));
}));

// 创建独立于编辑和导出权限。结构和计算后的位置由两端共同校验，应用时不再传入图层参数。
const createLayer = z.strictObject({
  type:z.enum(["FRAME","RECTANGLE","TEXT"]),name:z.string().min(1).max(160),
  parent:z.number().int().nonnegative().optional().describe("Zero-based index of an earlier FRAME. Omit for the first layer."),
  width:z.number().int().min(1).max(8192),height:z.number().int().min(1).max(8192),
  x:z.number().int().nonnegative().optional(),y:z.number().int().nonnegative().optional(),
  fill:z.string().regex(/^#[a-fA-F0-9]{6}$/).optional().describe("Solid #RRGGBB. Required for rectangles. Text defaults to black."),
  radius:z.number().int().nonnegative().optional().describe("Frames or rectangles only."),
  layout:z.enum(["NONE","VERTICAL","HORIZONTAL"]).optional().describe("Frames only. Fixed size, start aligned."),
  padding:z.number().int().nonnegative().optional(),gap:z.number().int().nonnegative().optional(),
  text:z.string().min(1).max(1000).optional().describe("Required for TEXT. Fixed text box."),
  fontSize:z.number().int().min(1).max(512).optional(),
  fontFamily:z.string().min(1).max(80).optional(),fontStyle:z.string().min(1).max(80).optional()
});
server.registerTool("figma_preview_create",{
  description:"Propose a new editable frame inside the selected visible unlocked FRAME without auto layout. No writes. First layer is the new root. Children reference earlier frames by index. Omit x/y in auto layout. Text defaults to Inter Regular 16. Review in Figma before applying.",
  inputSchema:z.strictObject({...selectedScope,layers:z.array(createLayer).min(1).max(20)})
},withErrors(async ({clientId,...payload})=>{
  planCreatedLayers(payload.layers);
  const client=bridge.requirePlugin(clientId);
  uniqueSource(bridge,client.fileKey);
  return ok(await bridge.sendPluginCommand(client,{type:"preview-create",payload},30000));
}));
server.registerTool("figma_apply_create",{
  description:"Apply exactly one creation plan within 120 seconds, only after explicit user authorization and approval in Figma. Returns new node IDs. Inspect the target before retrying after interruptions.",
  inputSchema:z.strictObject({clientId:selectedScope.clientId,planId:z.string().min(1).max(180)})
},withErrors(async ({clientId,planId})=>{
  const client=bridge.requirePlugin(clientId);
  uniqueSource(bridge,client.fileKey);
  return ok(await bridge.sendPluginCommand(client,{type:"apply-create",payload:{planId}},60000));
}));

server.registerTool("figma_preview_edit",{
  description:"Preview one rename or plain-text replacement on the exact layer enabled in Figma. Review before applying.",
  inputSchema:{...selectedScope,field:z.enum(["name","characters"]),value:z.string().min(1).max(4000)}
},withErrors(async ({clientId,...payload})=>{
  const client=bridge.requirePlugin(clientId);
  uniqueSource(bridge,client.fileKey);
  return ok(await bridge.sendPluginCommand(client,{type:"preview-edit",payload},30000));
}));
server.registerTool("figma_apply_edit",{
  description:"Apply the reviewed single-use plan on that same selected layer within 120 seconds. Requires explicit authorization.",
  inputSchema:{clientId:selectedScope.clientId,planId:z.string().min(1).max(180)}
},withErrors(async ({clientId,planId})=>{
  const client=bridge.requirePlugin(clientId);
  uniqueSource(bridge,client.fileKey);
  return ok(await bridge.sendPluginCommand(client,{type:"apply-edit",payload:{planId}},60000));
}));

// 预览和正式提交独立于单图层授权。面板审批不能通过 MCP 模拟。
server.registerTool("figma_preview_batch_edit",{
  description:"Preview one rename or plain-text edit per selected layer (2–20). Review all before/after values in Figma. No writes.",
  inputSchema:{clientId:selectedScope.clientId,documentId:selectedScope.documentId,pageId:selectedScope.pageId,
    changes:z.array(z.object({nodeId:selectedScope.nodeId,field:z.enum(["name","characters"]),
      value:z.string().min(1).max(4000)}).strict()).min(2).max(20)}
},withErrors(async ({clientId,...payload})=>{
  const client=bridge.requirePlugin(clientId);
  uniqueSource(bridge,client.fileKey);
  return ok(await bridge.sendPluginCommand(client,{type:"preview-batch",payload},30000));
}));
server.registerTool("figma_apply_batch_edit",{
  description:"Apply one explicitly authorized, panel-approved batch within 120 seconds. Inspect each result before retrying.",
  inputSchema:{clientId:selectedScope.clientId,planId:z.string().min(1).max(180)}
},withErrors(async ({clientId,planId})=>{
  const client=bridge.requirePlugin(clientId);
  uniqueSource(bridge,client.fileKey);
  return ok(await bridge.sendPluginCommand(client,{type:"apply-batch",payload:{planId}},60000));
}));

return server;
}

try {
  await run(bridge, async socket => {
    const server = createServer();
    socket.once("close", () => void server.close());
    await server.connect(new StdioServerTransport(socket, socket));
  });
} catch (error) {
  console.error("[figmabridge-mcp] " + error.message);
  process.exit(1);
}
