import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { pluginFiles } from "../scripts/plugin-source.js";
import { BUILD_VERSION } from "./build-info.js";
import { configuredPort, DEFAULT_PORT, hasBridgeInfo, readBridgeInfo } from "./pairing.js";
import { inspectService } from "./service.js";

const checkout = fileURLToPath(new URL("../",import.meta.url));
const read = file => {
  try { return fs.readFileSync(file,"utf8"); }
  catch { return null; }
};

/** 按实际入口逐一核对，不执行安装、改写 dist 或输出文件内容。 */
export function inspectInstallation(root=checkout) {
  const plugin = {missing:[],changed:[]};
  const targets = {"code.js":pluginFiles.code,"ui.html":pluginFiles.ui,"manifest.json":pluginFiles.manifest};
  for (const [name,expected] of Object.entries(targets)) {
    const actual=read(path.join(root,"dist",name));
    if (actual===null) plugin.missing.push(name);
    else if (actual!==expected) plugin.changed.push(name);
  }
  const dependencies=[];
  const pkg=JSON.parse(read(path.join(root,"package.json")));
  for (const [name,version] of Object.entries(pkg.dependencies)) {
    try {
      if (JSON.parse(read(path.join(root,"node_modules",name,"package.json"))).version===version) continue;
    } catch { /* 缺少依赖或清单损坏时统一建议按锁文件安装。 */ }
    dependencies.push(name);
  }
  return {plugin,dependencies};
}

/** 仅返回汇总。旧版本的状态响应中可能含有文件名、标识或本机目录。 */
export function summarizeService(status) {
  const {bridge,figmaClients,pendingCommands}=status;
  if (!Number.isInteger(bridge.port) || !Number.isInteger(bridge.sessions) ||
      !Number.isInteger(pendingCommands) || !Array.isArray(figmaClients)) throw new Error("Invalid status.");
  const version = typeof bridge.version==="string" && /^\d+\.\d+\.\d+(?:\+[0-9a-f]{16})?$/.test(bridge.version)
    ? bridge.version : null;
  const plugins={matching:0,different:0,unknown:0};
  for (const client of figmaClients) {
    if (!client.connected) continue;
    if (!client.pluginVersion) plugins.unknown++;
    else if (client.pluginVersion===BUILD_VERSION) plugins.matching++;
    else plugins.different++;
  }
  return {state:"online",version,port:bridge.port,sessions:bridge.sessions,pendingCommands,plugins};
}

/** 只读检查源码、构建产物、活动服务及插件。离线导出无需启动服务。 */
export async function diagnose() {
  const {plugin,dependencies}=inspectInstallation();
  const issues=[];
  const issue=(code,action)=>issues.push({code,action});
  if (Number(process.versions.node.split(".")[0])<20) issue("node","Use Node.js 20 or later.");
  if (dependencies.length) issue("dependencies","Run npm ci --ignore-scripts from the checkout.");
  if (plugin.missing.length || plugin.changed.length) issue("plugin-build","Run node src/cli.js setup, then reopen the desktop plugin.");
  let port=null;
  try { port=configuredPort(); }
  catch { issue("invalid-port","Check FIGMABRIDGE_PORT."); }
  const info=readBridgeInfo();
  let service={state:"offline"};
  if (info || hasBridgeInfo()) {
    try {
      const status=await inspectService(info);
      service=status ? summarizeService(status) : {state:"stale"};
    } catch { service={state:"unresponsive"}; }
  }
  if (service.state==="online") {
    if (port && service.port!==port)
      issue("port-mismatch","Check FIGMABRIDGE_PORT and FIGMABRIDGE_DATA_DIR before starting another service.");
    if (service.version!==BUILD_VERSION || info.version!==service.version)
      issue("service-build","Finish active jobs and close MCP clients. Run node src/cli.js stop, then node src/cli.js start.");
    if (service.plugins.different || service.plugins.unknown)
      issue("desktop-build","Reopen FigmaBridge from this checkout's dist/manifest.json and reconnect.");
  } else if (service.state==="stale") {
    issue("stale-record","Check the service process. If it has exited, run node src/cli.js start. Keep bridge-token.");
  } else if (service.state==="unresponsive") {
    issue("unresponsive","Check the active process and finish any pending work before restarting.");
  }
  // 自定义端口可用于隔离测试，但正式桌面清单只能连接默认端口。
  const desktop={port:DEFAULT_PORT};
  if (port!==DEFAULT_PORT || (service.state==="online" && service.port!==DEFAULT_PORT)) {
    desktop.state="custom-port";
    desktop.action="For Figma Desktop use port 45814 with the matching data directory.";
  } else if (issues.length) {
    desktop.state="check-issues";
  } else if (service.state==="offline") {
    desktop.state="offline";
    desktop.action="Manual export works offline. For AI access run node src/cli.js pair in an interactive terminal.";
  } else if (!service.plugins.matching) {
    desktop.state="disconnected";
    desktop.action="Open FigmaBridge and connect. If pairing was rejected run node src/cli.js pair again.";
  } else desktop.state="connected";
  return {ok:!issues.length,version:BUILD_VERSION,node:process.versions.node,designVersions:[1],
    plugin,dependencies,port,desktop,service,issues};
}
