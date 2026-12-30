import crypto from "node:crypto";
import { sourceId } from "./ids.js";
import { ASSET_TRANSFER, packageJsonParts } from "./package-json.js";
import { AssetReceiver } from "./asset-receiver.js";
import { BUILD_VERSION } from "./build-info.js";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import {
  configuredPort,
  ensureDataDir,
  getDataDir,
  loadOrCreateToken,
  removeBridgeInfo,
  writeBridgeInfo,
} from "./pairing.js";

const configuredLimit = Number(process.env.FIGMABRIDGE_MAX_BODY_MB);
const MAX_BODY_BYTES = (Number.isFinite(configuredLimit) && configuredLimit > 0 ? configuredLimit : 256) * 1024 * 1024;
// 轮询可能持续 25 秒，导出中不回收会话。
const CLIENT_STALE_MS = 75000;
const EXPORT_CLEANUP_MS = 5000;

const CORS_HEADERS = {
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Allow-Private-Network": "true",
};

/** 把字符串压成安全的文件名，避免桥写盘时被节点名里的特殊字符影响。 */
function safeFile(value, fallback = "item") {
  const text = String(value || fallback)
    .replace(/[\\/:*?"<>|\r\n\t]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  return (text || fallback).slice(0, 96);
}

function sendJson(res, status, payload) {
  if (res.writableEnded) {
    return;
  }

  const body = payload === undefined ? "" : JSON.stringify(payload);
  res.writeHead(status, {
    ...CORS_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sendNoContent(res) {
  if (res.writableEnded) {
    return;
  }

  res.writeHead(204, CORS_HEADERS);
  res.end();
}

/** 等待每次写入后再复用缓冲区。encodeInto 以完整字符为界，中文与表情跨批次也不会损坏。 */
async function writePackageParts(file, data, signal) {
  const parts = Array.isArray(data?.assets) ? packageJsonParts(data) :
    [typeof data === "string" ? data : JSON.stringify(data)];
  const encoder = new TextEncoder(), buffer = new Uint8Array(256 * 1024);
  let bytes = 0, filled = 0;
  for (const part of parts) {
    if (typeof part !== "string") throw new Error("Invalid package data.");
    for (let offset = 0; offset < part.length;) {
      signal?.throwIfAborted();
      const {read,written} = encoder.encodeInto(part.slice(offset),buffer.subarray(filled));
      offset += read;
      filled += written;
      bytes += written;
      // 让短字段共用一次写入。剩余不足四字节时先腾出一个完整码点的空间。
      if (filled > buffer.length-4) {
        await file.writeFile(buffer.subarray(0,filled));
        filled = 0;
      }
    }
  }
  if (filled) await file.writeFile(buffer.subarray(0,filled));
  return bytes;
}

function readPluginBody(req,signal,splitAssets) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let receiver = splitAssets ? new AssetReceiver(MAX_BODY_BYTES,req.headers["content-length"]) : null;
    let size = 0, failed = false;
    // 请求可能还在慢速上传。任务结束就释放缓存，后续数据只排空，不拼接或解析。
    const cancelled = ()=>fail("Stale or mismatched plugin result.",409);
    function fail(message,status) {
      if (failed) return;
      failed = true;
      signal?.removeEventListener("abort",cancelled);
      chunks.length = 0;
      receiver = null;
      reject(Object.assign(new Error(message),{status}));
    }
    function oversized() {
      fail(`Request exceeds ${MAX_BODY_BYTES} bytes. Export a smaller subtree.`,413);
    }
    req.on("aborted",()=>fail("Plugin upload interrupted. Check the result before retrying.",400));
    req.on("error",()=>fail("Plugin upload failed. Check the result before retrying.",400));
    signal?.addEventListener("abort",cancelled,{once:true});
    // 拒绝后只排空请求流，让客户端有机会收到 413，避免保留已累计的大块内存。
    if (Number(req.headers["content-length"]) > MAX_BODY_BYTES) {
      oversized();
      req.resume();
      return;
    }
    req.on("data", (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        oversized();
        return;
      }

      if (receiver) {
        try { receiver.push(chunk); }
        catch (error) {
          if (error instanceof RangeError) oversized();
          else fail("Invalid plugin asset transfer.",400);
        }
      } else chunks.push(chunk);
    });
    req.on("end", () => {
      if (failed) return;
      signal?.removeEventListener("abort",cancelled);
      if (receiver) {
        try { resolve(receiver.finish()); }
        catch { fail("Incomplete plugin asset transfer.",400); }
        receiver = null;
        return;
      }
      if (chunks.length === 0) {
        resolve({});
        return;
      }

      try {
        const json = Buffer.concat(chunks,size).toString("utf8");
        chunks.length = 0;
        resolve(JSON.parse(json));
      } catch {
        fail("Invalid plugin JSON.",400);
      }
    });
  });
}

function authToken(req, url, body) {
  const header = req.headers.authorization || "";
  if (header.startsWith("Bearer ")) {
    return header.slice("Bearer ".length).trim();
  }

  return String((body && body.token) || "");
}

/**
 * 本机唯一监听方。插件重开后可以重新注册。
 */
export class Bridge {
  constructor(options = {}) {
    this.version = options.version || BUILD_VERSION;
    this.build = process.env.FIGMABRIDGE_MANAGED_BUILD || "";
    this.port = configuredPort(options.port);
    this.token = options.token;
    this.startedAt = new Date().toISOString();
    this.dataDir = ensureDataDir();
    this.screenshotDir = path.join(this.dataDir, "screenshots");
    this.defaultOutboxDir = path.join(this.dataDir, "outbox");
    this.pluginClients = new Map();
    this.pending = new Map();
    this.server = null;
    this.cleanupTimer = null;
  }

  async start(ipc) {
    this.server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((error) => {
        sendJson(res, 500, { ok: false, error: error.message || String(error) });
      });
    });

    await new Promise((resolve, reject) => {
      const onError = (error) => {
        this.server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.server.off("error", onError);
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.port, "127.0.0.1");
    });

    const address = this.server.address();
    if (address && typeof address === "object" && address.port) {
      // 传入 0 时由系统分配端口；测试和自定义端口场景都能拿到真实监听端口。
      this.port = address.port;
    }

    // 抢到监听端口的进程才有权创建凭据或发布连接信息。
    this.token ||= loadOrCreateToken();
    const bridgeInfo = {
      ipc,
      port: this.port,
      token: this.token,
      pid: process.pid,
      version: this.version,
      startedAt: this.startedAt,
    };
    const infoPath = writeBridgeInfo(bridgeInfo);
    this.cleanupTimer = setInterval(() => this.cleanupStaleClients(), 60 * 1000);
    this.cleanupTimer.unref();
    return { ...bridgeInfo, infoPath };
  }

  stop() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }

    for (const pending of this.pending.values()) {
      this.releaseCommand(pending);
      pending.reject(new Error("Bridge stopped."));
    }

    for (const client of [...this.pluginClients.values()]) {
      client.stopping?.finish();
      if (client.waiter) {
        clearTimeout(client.waiter.timer);
        sendNoContent(client.waiter.res);
        client.waiter = null;
      }
    }

    if (this.server) {
      this.server.close();
      // 关闭 keep-alive 连接，避免测试或快速重启时端口被旧连接占用。
      if (typeof this.server.closeAllConnections === "function") {
        this.server.closeAllConnections();
      }
      this.server = null;
    }

    removeBridgeInfo(this.startedAt);
  }

  async handleRequest(req, res) {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    // 回显 Origin 比固定 * 更容易通过 Chrome 的 Private Network Access 预检。
    res.setHeader("Access-Control-Allow-Origin", req.headers.origin || "*");
    res.setHeader("Vary", "Origin");

    if (req.method === "OPTIONS") {
      sendNoContent(res);
      return;
    }

    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true, service: "figmabridge-mcp", version: this.version, port: this.port });
      return;
    }

    // 上传失败时请求体可能不完整。仅用已认证请求携带的会话与任务号通知对应等待者。
    const resultId = url.pathname === "/plugin/result" && url.searchParams.get("requestId");
    const source = url.searchParams.get("clientId");
    const authenticated = resultId && this.isValidToken(authToken(req,url,null));
    const splitAssets = req.headers["content-type"] === ASSET_TRANSFER;
    let signal;
    if (req.method === "POST" && authenticated) {
      const pending = this.pending.get(resultId);
      const client = this.pluginClients.get(source);
      // 只给已认证、已送达且来源一致的上传绑定任务。保留取消后的插件清理回执。
      if (pending?.delivered && pending.client === client) {
        pending.uploads ??= new AbortController();
        signal = pending.uploads.signal;
      } else if (client?.stopping?.requestId !== resultId) {
        req.resume();
        sendJson(res,409,{ok:false,error:"Stale or mismatched plugin result."});
        return;
      }
    }
    // 新格式只用于已送达的导出，且必须在读首行前确认来源。
    if (splitAssets && (!signal || this.pending.get(resultId)?.type !== "export-screen")) {
      req.resume();
      sendJson(res,authenticated ? 409 : 401,{ok:false,error:"Unexpected asset transfer."});
      return;
    }
    let body;
    try {
      body = req.method === "POST" ? await readPluginBody(req,signal,splitAssets) : null;
    } catch (error) {
      if (authenticated)
        this.handleResult("plugin",{clientId:source,requestId:resultId,ok:false,error:error.message});
      if (!res.destroyed) sendJson(res,error.status || 400,{ok:false,error:error.message});
      return;
    }
    const token = authToken(req, url, body);
    if (!this.isValidToken(token)) {
      sendJson(res, 401, { ok: false, error: "Invalid bridge token." });
      return;
    }

    if (req.method === "GET" && url.pathname === "/status") {
      const summary = url.searchParams.get("summary") === "1";
      const status = this.getStatus();
      if (summary) { delete status.pairing; }
      sendJson(res, 200, status);
      return;
    }

    if (req.method === "POST" && url.pathname === "/plugin/register") {
      const client = this.registerPlugin(body || {});
      sendJson(res, 200, { ok: true, clientId: client.id, port: this.port, serviceVersion:this.version,
        maxBodyBytes:MAX_BODY_BYTES, assetTransfer:ASSET_TRANSFER });
      return;
    }

    if (req.method === "POST" && url.pathname === "/plugin/disconnect") {
      const client = this.pluginClients.get(body.clientId);
      if (client) this.disconnectPlugin(client);
      sendJson(res, 200, { ok:true });
      return;
    }

    if (req.method === "POST" && url.pathname === "/plugin/info") {
      this.updatePluginInfo(body || {});
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && url.pathname === "/plugin/poll") {
      const clientId = url.searchParams.get("clientId") || "";
      const waitMs = Math.max(1000, Math.min(30000, Number(url.searchParams.get("wait") || 25000)));
      this.pollPlugin(clientId, res, waitMs);
      return;
    }

    if (req.method === "POST" && url.pathname === "/plugin/result") {
      if ((resultId && (body?.requestId !== resultId || body?.clientId !== source)) ||
          !this.handleResult("plugin", body || {})) {
        sendJson(res,409,{ok:false,error:"Stale or mismatched plugin result."});
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "POST" && url.pathname === "/plugin/progress") {
      this.handleProgress("plugin", body || {});
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 404, { ok: false, error: `Unknown route: ${req.method} ${url.pathname}` });
  }

  isValidToken(token) {
    if (!token || !this.token || token.length !== this.token.length) {
      return false;
    }

    try {
      return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(this.token));
    } catch {
      return false;
    }
  }

  registerPlugin(body) {
    const clientId = String(body.clientId || crypto.randomUUID());
    const existing = this.pluginClients.get(clientId);
    if (existing && existing.fileKey && body.fileKey && existing.fileKey !== body.fileKey)
      this.disconnectPlugin(existing);
    else if (existing) {
      existing.closedPoll = null;
      existing.fileKey = body.fileKey || existing.fileKey || "";
      existing.fileName = body.fileName || existing.fileName || "";
      existing.pluginVersion = body.pluginVersion || existing.pluginVersion || "";
      existing.lastSeen = Date.now();
      return existing;
    }

    const client = {
      kind: "plugin",
      id: clientId,
      fileKey: body.fileKey || "",
      fileName: body.fileName || "",
      pluginVersion: body.pluginVersion || "",
      lastSeen: Date.now(),
      queue: [],
      waiter: null,
      lock: Promise.resolve(),
    };
    this.pluginClients.set(clientId, client);
    return client;
  }

  /** 主动断开后取消排队和等待，已送达的编辑结果不能假定未执行。 */
  disconnectPlugin(client) {
    client.stopping?.finish();
    if (client.waiter) {
      clearTimeout(client.waiter.timer);
      sendNoContent(client.waiter.res);
      client.waiter = null;
    }
    this.pluginClients.delete(client.id);
    client.queue.length = 0;
    for (const pending of this.pending.values()) {
      if (pending.client !== client) continue;
      this.releaseCommand(pending);
      pending.reject(new Error(pending.delivered ?
        "Plugin disconnected after delivery. Inspect the result before retrying." : "Plugin disconnected before delivery."));
    }
  }

  updatePluginInfo(body) {
    const client = this.pluginClients.get(String(body.clientId || ""));
    if (!client) {
      return;
    }

    if (body.fileKey && client.fileKey && client.fileKey !== body.fileKey && this.hasPendingCommand(client)) {
      this.disconnectPlugin(client);
      return;
    }
    client.fileKey = body.fileKey || client.fileKey || "";
    client.fileName = body.fileName || client.fileName || "";
    client.pluginVersion = body.pluginVersion || client.pluginVersion || "";
    client.lastSeen = Date.now();
  }

  pollPlugin(clientId, res, waitMs) {
    const client = this.pluginClients.get(clientId);
    if (!client) {
      sendJson(res, 404, { ok: false, error: "Unknown Figma plugin client. Reconnect the plugin." });
      return;
    }

    client.lastSeen = Date.now();
    client.closedPoll = null;
    this.deliverOrWait(client, res, waitMs);
  }

  markDelivered(requestId) {
    const pending = this.pending.get(String(requestId || ""));
    if (pending) {
      pending.delivered = true;
    }
  }

  deliverOrWait(client, res, waitMs) {
    const queued = client.queue.shift();
    if (queued) {
      // 同一客户端只保留一个长轮询；旧请求先结束，避免重连后出现两个等待者。
      if (client.waiter) {
        clearTimeout(client.waiter.timer);
        sendNoContent(client.waiter.res);
        client.waiter = null;
      }
      this.markDelivered(queued.requestId);
      sendJson(res, 200, { command: queued });
      return;
    }

    if (client.waiter) {
      clearTimeout(client.waiter.timer);
      sendNoContent(client.waiter.res);
    }

    const timer = setTimeout(() => {
      client.waiter = null;
      sendNoContent(res);
    }, waitMs);
    client.waiter = { res, timer };
    // 插件重开或 Editor 退出会提前关闭请求。旧请求不能清掉重连后的等待者。
    res.once("close", () => {
      if (client.waiter?.res !== res) return;
      clearTimeout(timer);
      client.waiter = null;
      // 未正常响应的轮询多为关闭窗口。短暂保留重连机会，不把旧窗口长期当成副本。
      if (client.kind === "plugin" && !res.writableEnded) {
        const closed = client.closedPoll = {};
        setTimeout(() => {
          if (client.closedPoll === closed && !client.waiter && !this.hasPendingCommand(client)
              && this.pluginClients.get(client.id) === client) this.pluginClients.delete(client.id);
        }, 1500).unref();
      }
    });
  }

  /** 任务退出时同时停止关联的上传，重复结果不能占用下一次导出的内存。 */
  releaseCommand(pending) {
    clearTimeout(pending.timer);
    this.pending.delete(pending.requestId);
    pending.uploads?.abort();
  }

  handleResult(kind, body) {
    // 取消后到达的结果只能证明插件已退出旧任务，成功包也不得交付。
    const client = this.pluginClients.get(body.clientId);
    if (client?.stopping && client.kind === kind && client.stopping.requestId === body.requestId) {
      client.stopping.finish();
      return body.ok === false;
    }
    const pending = this.pending.get(String(body.requestId || ""));
    if (!pending || !pending.delivered || pending.kind !== kind || pending.client.id !== body.clientId ||
        this.pluginClients.get(body.clientId) !== pending.client) {
      return false;
    }

    this.releaseCommand(pending);
    pending.client.lastSeen = Date.now();

    if (body.ok === false) {
      pending.reject(new Error(body.error || "Command failed."));
      return true;
    }

    const result = body.result;
    pending.resolve(result);
    return true;
  }

  handleProgress(kind, body) {
    const pending = this.pending.get(String(body.requestId || ""));
    if (!pending || pending.kind !== kind || pending.client.id !== body.clientId) {
      return;
    }

    pending.client.lastSeen = Date.now();

  }

  requirePlugin(clientId) {
    this.cleanupStaleClients();
    if (clientId) {
      const client = this.pluginClients.get(String(clientId));
      if (!client) {
        throw new Error(`Figma plugin client not found: ${clientId}`);
      }

      return client;
    }

    const clients = [...this.pluginClients.values()].filter((item) => Date.now() - item.lastSeen < CLIENT_STALE_MS);
    if (clients.length === 0) {
      throw new Error(
        "No Figma plugin is connected. Run FigmaBridge and connect AI Bridge with pairing from figmabridge pair."
      );
    }

    if (clients.length > 1) {
      const names = clients.map((client) => `${client.fileName || "(unknown file)"} [${client.id}]`).join(", ");
      throw new Error(`Multiple Figma plugin clients are connected: ${names}. Pass clientId explicitly.`);
    }

    return clients[0];
  }

  /** 同一插件串行执行。排队期间即可向调用方返回取消，轮到它时跳过发送。 */
  async sendPluginCommand(client, command, timeoutMs, signal) {
    signal?.throwIfAborted();
    const requestId = crypto.randomUUID();
    const work = client.lock.then(() => {
      signal?.throwIfAborted();
      if (this.pluginClients.get(client.id) !== client) throw new Error("Plugin session changed. Refresh the selection.");
      return new Promise((resolve,reject) => {
        const timer = setTimeout(() => this.cancelCommand(client,requestId,
          new Error(`Timed out waiting for ${client.kind} command "${command.type}".`)),timeoutMs);
        this.pending.set(requestId,{requestId,kind:client.kind,type:command.type,client,
          delivered:false,resolve,reject,timer});
        this.dispatch(client,{...command,requestId});
      });
    });
    // 超时或取消立即结束调用。下一条命令短暂等待插件清理完当前副本。
    client.lock = work.then(() => {}, () => client.stopping?.done);
    if (!signal) return work;
    let onAbort;
    const aborted = new Promise((_,reject) => {
      onAbort = () => {
        const error = new Error("Command cancelled.");
        this.cancelCommand(client,requestId,error);
        reject(error);
      };
      signal.addEventListener("abort",onAbort,{once:true});
    });
    try {
      return await Promise.race([work,aborted]);
    } finally {
      signal.removeEventListener("abort",onAbort);
    }
  }

  /** 已送达的导出使用单向取消通知，不能排在自身的结果之后。 */
  cancelCommand(client,requestId,error) {
    const pending = this.pending.get(requestId);
    if (!pending || pending.client !== client) return;
    this.releaseCommand(pending);
    if (!pending.delivered) {
      client.queue = client.queue.filter(item => item.requestId !== requestId);
    } else if (pending.type === "export-screen") {
      const stop = {type:"cancel-export",requestId:crypto.randomUUID(),payload:{requestId}};
      let finish;
      const done = new Promise(resolve => {
        // 兼容不识别取消的旧插件。清理超时后仍由沙箱拒绝并发渲染。
        const timer = setTimeout(() => finish(),EXPORT_CLEANUP_MS);
        finish = () => {
          clearTimeout(timer);
          client.queue = client.queue.filter(item => item !== stop);
          client.stopping = null;
          resolve();
        };
      });
      client.stopping = {requestId,done,finish};
      this.dispatch(client,stop);
    }
    pending.reject(error);
  }

  /** 有等待的长轮询时立即交付，其他时候留给下一次轮询。 */
  dispatch(client,command) {
    const waiter = client.waiter;
    if (waiter && !waiter.res.destroyed && !waiter.res.writableEnded) {
      clearTimeout(waiter.timer);
      client.waiter = null;
      this.markDelivered(command.requestId);
      sendJson(waiter.res,200,{command});
    } else client.queue.push(command);
  }

  /** 只在最后一次取消检查通过后发布文件。出错时清理本次独占目录。 */
  async writePackageFile(packageData, meta, signal) {
    signal?.throwIfAborted();
    const dir = path.join(this.defaultOutboxDir, crypto.randomUUID());
    fs.mkdirSync(this.defaultOutboxDir, { recursive: true });
    fs.mkdirSync(dir);
    // 增量文件不能被旧消费端的完整包扫描器误识别。
    const extension=meta.delta===true ? "figdelta.json" : "figdesign.json";
    const fileName = `${safeFile(meta.nodeName, "screen")}_${safeFile(meta.nodeId, "node")}.${extension}`;
    const filePath = path.join(dir, fileName);
    // 在独占新目录内完成写入后才公开正式扩展名，进程中断只可能留下 .part。
    const part = path.join(dir,"package.part");
    let bytes;
    try {
      const file = await fs.promises.open(part,"wx");
      try {
        bytes = await writePackageParts(file,packageData,signal);
      } finally {
        await file.close();
      }
      // 检查和改名之间不再让出事件循环，避免取消后仍发布新包。
      signal?.throwIfAborted();
      fs.renameSync(part,filePath);
    } catch (error) {
      try { fs.rmSync(part,{force:true}); fs.rmdirSync(dir); }
      catch { throw new Error(`Package not saved. Inspect incomplete output in ${dir}`); }
      throw error;
    }
    return { filePath, bytes };
  }

  writeScreenshot(base64, meta) {
    const runDir = path.join(this.screenshotDir, new Date().toISOString().replace(/[:.]/g, "-"));
    fs.mkdirSync(runDir, { recursive: true });
    const filePath = path.join(runDir, `${safeFile(meta.nodeId, "node")}.png`);
    fs.writeFileSync(filePath, Buffer.from(base64 || "", "base64"));
    return filePath;
  }

  getStatus() {
    const now = Date.now();
    const pluginClients = [...this.pluginClients.values()].map((client) => ({
      clientId: client.id,
      fileKey: client.fileKey,
      fileId: sourceId(client.fileKey,"F"),
      fileName: client.fileName,
      pluginVersion: client.pluginVersion,
      versionMatch: client.pluginVersion ? client.pluginVersion === this.version : null,
      connected: now - client.lastSeen < CLIENT_STALE_MS || this.hasPendingCommand(client),
      lastSeenSecondsAgo: Math.round((now - client.lastSeen) / 1000),
    }));
    const result = {
      bridge: {
        sessions: this.sessions || 0,
        build: this.build,
        version: this.version,
        port: this.port,
        maxBodyBytes:MAX_BODY_BYTES,
        url: `http://127.0.0.1:${this.port}`,
        startedAt: this.startedAt,
        dataDir: this.dataDir,
      },
      pairing: {
        port: this.port,
        instructions:
          "Open the FigmaBridge plugin, expand AI Bridge, paste the port and token, then click Connect.",
      },
      figmaClients: pluginClients,
      pendingCommands: this.pending.size,

    };

    return result;
  }

  hasPendingCommand(client) {
    return !!client.stopping || [...this.pending.values()].some((pending) => pending.client === client);
  }

  cleanupStaleClients() {
    const cutoff = Date.now() - CLIENT_STALE_MS;
    for (const clients of [this.pluginClients]) {
      for (const [id, client] of clients) {
        if (client.lastSeen < cutoff && !client.waiter && !client.queue.length && !this.hasPendingCommand(client)) {
          clients.delete(id);
        }
      }
    }
  }
}

export { getDataDir };
