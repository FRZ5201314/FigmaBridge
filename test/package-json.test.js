import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { packageJsonParts } from "../src/package-json.js";

// 连同字段顺序、转义和未知扩展一起核对，不能只比较解析后的字段。
test("image segments reproduce the package and full plugin envelope byte for byte",()=>{
  const samples = new URL("../examples/",import.meta.url);
  for (const name of fs.readdirSync(samples).filter(n=>n.endsWith(".figdesign.json"))) {
    const pkg = JSON.parse(fs.readFileSync(new URL(name,samples),"utf8"));
    pkg.label = "报价 \" 🌟\n";
    pkg.assets.push({unknown:undefined,dataBase64:"a".repeat(262143)+"🌟\"\\\n\u0000"+"B".repeat(300000),name:"图层"});
    const envelope = {clientId:"demo",requestId:"r",result:{name:"设计",package:pkg,after:true},error:undefined};
    for (const e of [undefined,envelope]) {
      const parts = [...packageJsonParts(pkg,e)];
      assert.ok(parts.length>2);
      assert.equal(parts.join(""),JSON.stringify(e||pkg),name);
      assert.equal(new Blob(parts).size,Buffer.byteLength(JSON.stringify(e||pkg)));
    }
  }
});

test("large images split into small writes and many small assets share blocks",()=>{
  for (const [count,length] of [[1,8388608],[128,65536],[10000,128]]) {
    const assets = Array.from({length:count},(_,i)=>({path:i+".png",dataBase64:"A".repeat(length)}));
    const parts = [...packageJsonParts({assets})];
    assert.ok(parts.every(piece=>piece.length<=262144));
    assert.ok(parts.length<300);
    assert.equal(parts.join(""),JSON.stringify({assets}));
  }
});
