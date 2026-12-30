import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { assetTransferHeader, assetTransferParts, MAX_ASSET_HEADER, packageJsonParts } from "../src/package-json.js";
import { assetChunks } from "../src/asset-chunks.js";
import { AssetReceiver } from "../src/asset-receiver.js";
import { validateDesign } from "../src/protocol.js";

const MiB = 1024*1024;

// 首行和正文不依赖网络分块边界。用真实 PNG 覆盖多种填充，中文和换行必须原样保留。
test("split envelope reconstructs the exact design JSON across arbitrary network boundaries",async()=>{
  const pkg = JSON.parse(fs.readFileSync(new URL("../examples/sample.figdesign.json",import.meta.url)));
  pkg.design.selectedNodeName = "商品 🌟\n\"dataBase64\"";
  pkg.assets.push({...pkg.assets[0],path:"layers/large.png",dataBase64:"iVBORw0KGgoA"+"B".repeat(MiB)});
  pkg.assets.push({...pkg.assets[0],path:"layers/last.png"});
  const envelope = {clientId:"sample",requestId:"r",ok:true,result:{package:pkg,after:true}};
  const original = JSON.stringify(envelope);
  const header = assetTransferHeader(envelope,2*MiB);
  const bytes = Buffer.from(await new Blob([header,...assetTransferParts(pkg)]).arrayBuffer());
  assert.equal(assetTransferHeader(envelope,bytes.length-1),null);
  assert.equal(assetTransferHeader(envelope,bytes.length).size,header.size);
  assert.equal(JSON.stringify(envelope),original);
  for (const step of [7,65536,bytes.length]) {
    const reader = new AssetReceiver(bytes.length,String(bytes.length));
    for (let i=0;i<bytes.length;i+=step) reader.push(bytes.subarray(i,i+step));
    const decoded = reader.finish();
    const received = validateDesign(decoded.result.package);
    const large = received.assets[1];
    assert.equal(assetChunks(large).length,5);
    assert.equal([...packageJsonParts(received,decoded)].join(""),original);
    assert.ok(assetChunks(large),"validation and writing must not flatten images");
    assert.equal(JSON.stringify(decoded),original);
    assert.ok(!assetChunks(large),"ordinary string reads stay compatible");
  }
});

test("fragmented UTF-8 headers survive a reused network buffer and end next to image bytes",()=>{
  const reader = new AssetReceiver(MiB);
  const pkg = {name:"图🌟".repeat(3000),assets:[{dataBase64:4}]};
  const header = Buffer.from(JSON.stringify({ok:true,result:{package:pkg}}));
  // 每次只传一个字节，传完立即复用同一缓冲区。
  const byte = Buffer.alloc(1);
  for (const value of header) {
    byte[0] = value;
    reader.push(byte);
  }
  reader.push(Buffer.from("\nAA=="));
  assert.deepEqual(reader.finish().result.package,{name:pkg.name,assets:[{dataBase64:"AA=="}]});
});

// 模拟复用的网络缓冲区，覆盖首个和最后一个块的边界以及跨块换图。
function receiveImages(images) {
  const pkg = JSON.parse(fs.readFileSync(new URL("../examples/sample.figdesign.json",import.meta.url)));
  pkg.assets = images.map((text,index)=>({...pkg.assets[0],path:index?"layers/large"+index+".png":pkg.assets[0].path,
    dataBase64:text.length}));
  const reader = new AssetReceiver(10*MiB);
  reader.push(Buffer.from(JSON.stringify({ok:true,result:{package:pkg}})+"\n"));
  const block = Buffer.alloc(2047);
  for (const text of images) {
    for (let i=0;i<text.length;i+=block.length) {
      const size = block.write(text.slice(i,i+block.length),"latin1");
      reader.push(block.subarray(0,size));
      block.fill(0);
    }
  }
  return reader.finish().result.package;
}

test("block boundaries preserve order, padding, explicit string access and later assignments",()=>{
  const block = 256*1024;
  const images = [32*1024-4,32*1024,block-4,block,block+4,2*block].map((length,i)=>
    "iVBORw0KGgo".padEnd(length-2,String(i))+"==");
  const pkg = validateDesign(receiveImages(images));
  assert.deepEqual(pkg.assets.map(a=>assetChunks(a)?.length||0),[0,1,1,1,2,2]);
  assert.deepEqual(JSON.parse([...packageJsonParts(pkg)].join("")).assets.map(a=>a.dataBase64),images);
  const [replaced,read] = pkg.assets.slice(-2);
  replaced.dataBase64 = "invalid";
  assert.ok(!assetChunks(replaced));
  assert.throws(()=>validateDesign(pkg),/PNG asset/);
  replaced.dataBase64 = images[0];
  assert.equal(validateDesign(pkg),pkg);
  assert.equal(read.dataBase64,images.at(-1));
  assert.ok(!assetChunks(read));
  assert.equal([...packageJsonParts(pkg)].join(""),JSON.stringify(pkg));
});

test("split PNG validation rejects a bad prefix and fake chunk fields cannot replace dataBase64",()=>{
  const pkg = receiveImages(["A".repeat(MiB)]);
  assert.throws(()=>validateDesign(pkg),/PNG asset/);
  assert.ok(assetChunks(pkg.assets[0]));
  Object.defineProperty(pkg.assets[0],"dataBase64",{value:"not an image"});
  pkg.assets[0].chunks = ["iVBORw0KGgo"];
  assert.ok(!assetChunks(pkg.assets[0]));
  assert.throws(()=>validateDesign(pkg),/PNG asset/);
});

test("small or metadata-heavy results keep the original JSON path",()=>{
  const pkg = {assets:[{dataBase64:"AAAA"}]};
  const envelope = {ok:true,result:{package:pkg}};
  assert.equal(assetTransferHeader(envelope),null);
  pkg.assets[0].dataBase64 = "A".repeat(MiB);
  pkg.note = "界".repeat(Math.ceil(MAX_ASSET_HEADER/3));
  assert.equal(assetTransferHeader(envelope),null);
});

test("invalid or incomplete transfer lengths, padding and extra bytes are rejected",()=>{
  const line = lengths=>JSON.stringify({ok:true,result:{package:{assets:lengths.map(dataBase64=>({dataBase64}))}}})+"\n";
  const decode = (input,length)=>{
    const reader = new AssetReceiver(10*MiB,length);
    for (const part of input) reader.push(Buffer.from(part));
    return reader.finish();
  };
  for (const lengths of [[],[0],[-4],[1.25],[5],["4"],[null],[4,16*MiB]]) {
    assert.throws(()=>decode([line(lengths)]),/Invalid|too large/);
  }
  assert.throws(()=>decode([Buffer.alloc(MAX_ASSET_HEADER+1,32)]),/header too large/);
  assert.throws(()=>decode([line([4]),"AAAA"],500),/Mismatched/);
  for (const input of [[""],["{}"],[line([4]),"AA"],[line([4,4]),"AAAA"],[line([4]),"AAAAA"],
    [line([4]),"AA=A"],[line([4]),"AA=","B"],[line([4]),"B==="],[line([4]),"AA\nB"],
    [line([4]),Buffer.from([193,65,65,65])]]) assert.throws(()=>decode(input),/Incomplete|Invalid|Unexpected/);
  const good = decode([line([4,4]),"AA=","=AA","A="]);
  assert.deepEqual(good.result.package.assets.map(a=>a.dataBase64),["AA==","AAA="]);
});
