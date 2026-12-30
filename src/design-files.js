import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { validateDesign } from "./protocol.js";

export const defaultDesignLimit=256*1024*1024;

/** MCP 只接收本服务新建的独占交付目录中的包，CLI 则由本地调用者直接指定文件。 */
function packagePath(file,outbox,delta=false) {
  if (!file || typeof file!=="string") throw new Error("Specify a design package path.");
  if (!outbox) return file;
  const invalid=()=>new Error("Use a package path returned by this bridge's export tool.");
  if (!path.isAbsolute(file)) throw invalid();
  const parts=path.relative(outbox,file).split(path.sep);
  const name=delta ? /^[^/\\:]+\.figdelta\.json$/i : /^[^/\\:]+\.figdesign\.json$/i;
  if (parts.length!==2 || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(parts[0]) ||
      !name.test(parts[1])) throw invalid();
  const dir=path.join(outbox,parts[0]), full=path.join(dir,parts[1]);
  try {
    const stat=fs.lstatSync(full);
    if (!stat.isFile() || stat.nlink!==1 || !fs.lstatSync(dir).isDirectory() || !fs.lstatSync(outbox).isDirectory() ||
        path.relative(fs.realpathSync.native(outbox),fs.realpathSync.native(full))!==parts.join(path.sep))
      throw invalid();
    return full;
  } catch { throw invalid(); }
}

/** 不回显 JSON 解析器截取的设计内容或配对目录。只解析完整的普通文件。 */
function readJsonFile(file,maxBytes=defaultDesignLimit) {
  const info=fs.statSync(file);
  if (!info.isFile() || info.size>maxBytes) throw new Error("Expected a regular file within the package size limit.");
  const data=fs.readFileSync(file,"utf8");
  try {return JSON.parse(data);}
  catch {throw new Error("Invalid package JSON.");}
}

export function readDesignFile(file,{outbox,maxBytes}={}) {
  return validateDesign(readJsonFile(packagePath(file,outbox),maxBytes));
}

export function readDeltaFile(file,{outbox,maxBytes}={}) {
  return readJsonFile(packagePath(file,outbox,true),maxBytes);
}

export function sameDesignSource(a,b) {
  if (!["documentId","pageId","nodeId"].every(key=>a.source[key]===b.source[key]))
    throw new Error("Design sources differ. Compare exports of the same document, page and root.");
}

/** 按完整 PNG 文件内容复用，忽略图片路径和编码顺序。消费端仍需执行实际的 PNG 解码。 */
export function indexDesignAssets(pkg) {
  const paths=new Map(), unique=new Map();
  let bytes=0;
  for (const asset of pkg.assets) {
    const {hash,length}=imageFingerprint(asset.dataBase64);
    bytes+=length;
    paths.set(asset.path.toLowerCase(),hash);
    if (!unique.has(hash)) unique.set(hash,{bytes:length,asset});
  }
  return {paths,unique,bytes};
}

/** 校验规范 Base64 和基础文件边界，摘要覆盖完整 PNG 字节。 */
export function imageFingerprint(value) {
  if (typeof value!=="string" || value.length%4 || !value.startsWith("iVBORw0KGgo"))
    throw new Error("Invalid PNG encoding.");
  const data=Buffer.from(value,"base64");
  if (data.length<45 || data.toString("base64")!==value ||
      data.readUInt32BE(8)!==13 || data.toString("latin1",12,16)!=="IHDR" ||
      !data.readUInt32BE(16) || !data.readUInt32BE(20) ||
      data.toString("latin1",data.length-8,data.length-4)!=="IEND")
    throw new Error("Invalid or incomplete PNG file.");
  return {hash:createHash("sha256").update(data).digest("hex"),length:data.length};
}
