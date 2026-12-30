import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { packageJsonParts } from "./package-json.js";
import { defaultDesignLimit, imageFingerprint, indexDesignAssets, sameDesignSource } from "./design-files.js";
import { validateDesign } from "./protocol.js";

const format="figma-bridge.delta";
const digest=value=>typeof value==="string" && /^[0-9a-f]{64}$/.test(value);

/** 对服务实际交付的紧凑 JSON 分段摘要。保留导出时间、字段顺序及图片路径，拒绝套用相似的旧稿。 */
function measure(data,maxBytes) {
  const hash=createHash("sha256");
  let bytes=0;
  for (const part of packageJsonParts(data)) {
    bytes+=Buffer.byteLength(part);
    if (bytes>maxBytes) throw new Error("Delivery exceeds the size limit.");
    hash.update(part);
  }
  return {hash:hash.digest("hex"),bytes};
}

/** 可选的离线交付文件。保留新版全部清单，图片位置改用内容索引，旧包已有的 PNG 不再写入。 */
export function createDesignDelta(before,after,{maxBytes=defaultDesignLimit}={}) {
  validateDesign(before);
  validateDesign(after);
  sameDesignSource(before,after);
  const base=measure(before,maxBytes), target=measure(after,maxBytes);
  const a=indexDesignAssets(before), b=indexDesignAssets(after);
  const assets=[];
  let pngBytes=0;
  for (const [hash,{asset,bytes}] of b.unique) {
    if (a.unique.has(hash)) continue;
    assets.push({hash,dataBase64:asset.dataBase64});
    pngBytes+=bytes;
  }
  const next={...after,assets:after.assets.map(row=>({...row,
    dataBase64:{sha256:b.paths.get(row.path.toLowerCase())}}))};
  const delta={format,version:1,baseHash:base.hash,targetHash:target.hash,next,assets};
  const bytes=measure(delta,maxBytes).bytes;
  return {delta,summary:{source:after.source,bytes,fullBytes:target.bytes,savedBytes:target.bytes-bytes,
    needed:assets.length,pngBytes,reused:b.unique.size-assets.length,duplicates:b.paths.size-b.unique.size}};
}

/** 只在内存中重建并校验目标包。错误基线、重复、多余、缺失或损坏的图片均不能落盘。 */
export function restoreDesignDelta(before,delta,{maxBytes=defaultDesignLimit}={}) {
  validateDesign(before);
  if (delta?.format!==format || delta.version!==1 || !digest(delta.baseHash) || !digest(delta.targetHash) ||
      !Array.isArray(delta.assets) || !delta.next?.source || !Array.isArray(delta.next.assets) ||
      Object.keys(delta).length!==6) throw new Error("Invalid design delta.");
  sameDesignSource(before,delta.next);
  if (measure(before,maxBytes).hash!==delta.baseHash)
    throw new Error("The original baseline package is required.");
  const images=indexDesignAssets(before).unique, pending=new Set();
  for (const row of delta.assets) {
    if (!digest(row?.hash) || Object.keys(row).length!==2 || images.has(row.hash) ||
        imageFingerprint(row.dataBase64).hash!==row.hash) throw new Error("Invalid or duplicate delta image.");
    images.set(row.hash,{asset:row});
    pending.add(row.hash);
  }
  // 先限制所有引用展开后的体积。大量重复引用不能绕过完整包的大小上限。
  let length=0;
  const assets=delta.next.assets.map(entry=>{
    const ref=entry?.dataBase64, hash=ref?.sha256;
    if (!digest(hash) || Object.keys(ref).length!==1 || !images.has(hash)) throw new Error("Missing delta image.");
    const dataBase64=images.get(hash).asset.dataBase64;
    length+=dataBase64.length;
    if (length>maxBytes) throw new Error("Expanded images exceed the package size limit.");
    pending.delete(hash);
    return {...entry,dataBase64};
  });
  if (pending.size) throw new Error("Unused delta images.");
  const pkg=validateDesign({...delta.next,assets});
  if (measure(pkg,maxBytes).hash!==delta.targetHash) throw new Error("Restored package integrity check failed.");
  return pkg;
}

/** 命令行只发布全新的目标文件。在同目录写完并关闭临时文件后，再用独占链接提交。 */
export function publishNewFile(file,data) {
  if (!file) throw new Error("Specify an unused output path.");
  const folder=path.dirname(file), part=path.join(folder,"."+randomUUID()+".part");
  let bytes=0;
  const handle=fs.openSync(part,"wx");
  try {
    try {
      for (const text of packageJsonParts(data)) {
        fs.writeFileSync(handle,text,"utf8");
        bytes+=Buffer.byteLength(text);
      }
    } finally {fs.closeSync(handle);}
    fs.linkSync(part,file);
  } finally {fs.unlinkSync(part);}
  return bytes;
}
