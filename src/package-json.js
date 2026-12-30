import { assetChunks } from "./asset-chunks.js";

// 仅用于面板到本机服务的单次 HTTP 请求，落盘仍使用原设计包 JSON。
export const ASSET_TRANSFER = "application/vnd.figmabridge.assets-v1";
export const MAX_ASSET_HEADER = 8 * 1024 * 1024;
// 收发和写盘使用相同的分片大小。小图沿用直接序列化，避免为每张图创建访问器。
export const ASSET_CHUNK_BYTES = 256 * 1024;
export const ASSET_CHUNK_THRESHOLD = 32 * 1024;

/** 首行是 UTF-8 元数据，图片原位写入 Base64 字节数。旧服务或接近上限时保留 JSON 路径。 */
export function assetTransferHeader(envelope,limit,staged=false,fields) {
  const result = envelope.result, pkg = result.package;
  let bytes = 0;
  const assets = pkg.assets.map(asset=>{
    const length = staged ? asset.dataBase64 : asset.dataBase64.length;
    bytes += length;
    return staged ? asset : {...asset,dataBase64:length};
  });
  if (bytes < 1024 * 1024 || assets.some(a=>!a.dataBase64 || a.dataBase64%4)) return null;
  const header = new Blob([...wrapPackage(pkg,envelope,[JSON.stringify(assets)],fields),"\n"]);
  if (header.size > MAX_ASSET_HEADER || (limit && header.size+bytes > limit)) return null;
  return header;
}

/** 图片按原顺序连续传送，切片只用于给面板留出响应取消的机会。 */
export function* assetTransferParts(pkg) {
  const step = ASSET_CHUNK_BYTES;
  for (const {dataBase64} of pkg.assets) {
    for (let start = 0; start < dataBase64.length; start += step)
      yield dataBase64.slice(start,start+step);
  }
}

// 面板已确认的清单按所属对象和字段定位。JSON 文件中的同名字段不能自行声明为预编码数据。
function* objectWith(object,key,parts,fields) {
  let separator = "{";
  const replacements = fields?.get(object);
  for (const name of Object.keys(object)) {
    const nested = fields?.has(object[name]);
    const value = name===key || nested ? null : replacements?.get(name) ?? JSON.stringify(object[name]);
    if (value === undefined) continue;
    yield separator + JSON.stringify(name) + ":";
    if (name===key) yield* parts;
    else if (nested) yield* objectWith(object[name],null,null,fields);
    else yield value;
    separator = ",";
  }
  yield separator === "{" ? "{}" : "}";
}

function wrapPackage(pkg,envelope,assets,fields) {
  const parts = objectWith(pkg,"assets",assets,fields);
  if (!envelope) return parts;
  return objectWith(envelope,"result",objectWith(envelope.result,"package",parts));
}

/** 按原字段顺序输出设计包或插件结果。面板与服务共用，避免把所有图片拼成一条宽字符串。 */
export function* packageJsonParts(pkg, envelope, images, fields, packedAssets) {
  let offset = 0;
  function* image(asset,parts) {
    yield '"';
    if (images) {
      // 面板已校验字符集和长度，按路径顺序嵌入 Blob，避免再还原整张图片字符串。
      const end = offset + asset.dataBase64;
      yield images.slice(offset,end);
      offset = end;
    } else if (parts) {
      // 只有接收器已经逐字节核对过 Base64 字符集的分片才能走这里。
      for (let i=0;i<parts.length;i++) yield parts.read(i);
    } else yield* imageText(asset.dataBase64);
    yield '"';
  }

  function* imageText(data) {
    for (let start = 0; start < data.length;) {
      let end = Math.min(start + ASSET_CHUNK_BYTES, data.length);
      // 异常输入也不能注入 JSON 或拆开代理对。普通 Base64 直接复用原字符串切片。
      if (end < data.length && /[\uD800-\uDBFF]/.test(data[end-1])) end--;
      const piece = data.slice(start,end);
      yield /[^A-Za-z0-9+/=]/.test(piece) ? JSON.stringify(piece).slice(1,-1) : piece;
      start = end;
    }
  }

  function* assets() {
    yield "[";
    for (let i = 0; i < pkg.assets.length; i++) {
      if (i) yield ",";
      // 小图组已包含组内分隔符，后续单图继续使用原始 Base64 的累计偏移。
      const group = packedAssets?.get(i);
      if (group) {
        yield group.blob;
        offset = group.end;
        i = group.next-1;
        continue;
      }
      const asset = pkg.assets[i];
      const chunks = assetChunks(asset);
      if (images || chunks || (typeof asset?.dataBase64 === "string" && asset.dataBase64.length >= ASSET_CHUNK_THRESHOLD))
        yield* objectWith(asset,"dataBase64",image(asset,chunks));
      else yield JSON.stringify(asset) ?? "null";
    }
    yield "]";
  }

  const parts = wrapPackage(pkg,envelope,assets(),fields);
  // 小字段合并后再交给 Blob 或文件，避免一万张小图产生数万次写入。
  let pending = "";
  for (const piece of parts) {
    if (typeof piece !== "string") {
      if (pending) yield pending;
      pending = "";
      yield piece;
      continue;
    }
    if (pending && pending.length + piece.length > 65536) {
      yield pending;
      pending = "";
    }
    if (piece.length >= 65536) yield piece;
    else pending += piece;
  }
  if (pending) yield pending;
}
