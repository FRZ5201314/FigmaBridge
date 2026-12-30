import { ASSET_CHUNK_BYTES, ASSET_CHUNK_THRESHOLD, MAX_ASSET_HEADER } from "./package-json.js";
import { attachAssetChunks } from "./asset-chunks.js";

/** 先读有限的元数据，随后按需分配图片缓冲块，不按声明长度预分配整张图。 */
export class AssetReceiver {
  constructor(limit,contentLength) {
    this.limit = limit;
    this.contentLength = contentLength;
    this.headerBytes = 0;
    this.index = 0;
    this.parts = [];
  }

  readHeader(chunk) {
    const newline = chunk.indexOf(10);
    const end = newline < 0 ? chunk.length : newline+1;
    const offset = this.headerBytes;
    this.headerBytes += end;
    if (this.headerBytes > MAX_ASSET_HEADER) throw new RangeError("Asset header too large.");
    // 完整首行直接解析。跨块时按需扩容，避免大量细碎切片引用原来的网络缓冲区。
    let header = chunk;
    if (offset || newline < 0) {
      if (!this.header || this.header.length < this.headerBytes) {
        const capacity = Math.max(this.headerBytes,this.header ? this.header.length*2 : 4096);
        const next = Buffer.allocUnsafe(Math.min(MAX_ASSET_HEADER,capacity));
        if (this.header) this.header.copy(next,0,0,offset);
        this.header = next;
      }
      chunk.copy(this.header,offset,0,end);
      if (newline < 0) return end;
      header = this.header;
    }
    // 整行到齐后再解码，避免截断中文或读入同批到达的第一张图片。
    this.header = null;
    this.body = JSON.parse(header.toString("utf8",0,this.headerBytes));
    this.assets = this.body?.result?.package?.assets;
    if (this.body?.ok !== true || !Array.isArray(this.assets) || !this.assets.length)
      throw new Error("Invalid asset header.");
    let size = this.headerBytes;
    for (const asset of this.assets) {
      const length = asset?.dataBase64;
      if (!Number.isSafeInteger(length) || length<=0 || length%4)
        throw new Error("Invalid asset length.");
      if (length > this.limit-size) throw new RangeError("Asset transfer too large.");
      size += length;
    }
    if (this.contentLength !== undefined && size !== Number(this.contentLength))
      throw new Error("Mismatched asset lengths.");
    this.remaining = this.assets[0].dataBase64;
    return end;
  }

  /** 一个网络块可以跨越多张图，也可能止于 Base64 的两个填充字符之间。 */
  push(chunk) {
    let start = this.body ? 0 : this.readHeader(chunk);
    while (start < chunk.length) {
      if (this.index >= this.assets.length) throw new Error("Unexpected asset bytes.");
      // 网络分块可能极小或复用底层内存，按固定上限保存独立副本。
      if (!this.block) {
        this.block = Buffer.allocUnsafe(Math.min(this.remaining,ASSET_CHUNK_BYTES));
        this.filled = 0;
      }
      const length = Math.min(this.block.length-this.filled,chunk.length-start);
      const text = chunk.toString("latin1",start,start+length);
      const pad = text.indexOf("=");
      if (/[^A-Za-z0-9+/=]/.test(text) || (pad>=0 && (this.remaining-pad>2 || !text.endsWith("="))) ||
          (this.padding && text!=="=")) throw new Error("Invalid asset data.");
      this.padding = pad>=0;
      chunk.copy(this.block,this.filled,start,start+length);
      this.filled += length;
      if (this.filled===this.block.length) {
        this.parts.push(this.block);
        this.block = null;
      }
      start += length;
      this.remaining -= length;
      if (this.remaining===0) {
        const asset = this.assets[this.index++];
        // 大图直接把分片交给校验器和写盘逻辑，不在末尾再分配整图字符串。
        if (asset.dataBase64 >= ASSET_CHUNK_THRESHOLD) attachAssetChunks(asset,this.parts);
        else asset.dataBase64 = this.parts[0].toString("latin1");
        this.parts = [];
        this.padding = false;
        this.remaining = this.assets[this.index]?.dataBase64;
      }
    }
  }

  finish() {
    if (!this.assets || this.index !== this.assets.length) throw new Error("Incomplete asset transfer.");
    return this.body;
  }
}
