import fs from "node:fs";
import { PNG } from "pngjs";

/** 合成同源的两个版本。按节点 ID 分别修改文案、图片、位置，删除末项并引入同图复用。 */
export function designRevisions() {
  const before=JSON.parse(fs.readFileSync(new URL("../examples/sample.figdesign.json",import.meta.url)));
  const layer=before.design.layers[0], node=before.nodes[1], png=before.assets[0];
  const box=(x,y)=>({x,y,width:2,height:2});
  const root=before.design.rootBounds;
  Object.assign(root,{x:0,y:0,width:100,height:60});
  before.nodes[0].bounds={...root};
  before.assets=[];before.design.layers=[];before.nodes.length=1;
  function add(pkg,i,image=png.dataBase64) {
    const id="1:"+i, name="Item "+i,bounds=box(i*5,12),path="layers/item"+i+".png";
    const text=i===2 ? {characters:"Old title",fontSize:12} : undefined;
    const type=text ? "TEXT" : node.type;
    pkg.nodes.push({...node,id,name,type,...(text ? {text} : {}),bounds:{...bounds}});
    pkg.design.layers.push({...layer,nodeId:id,nodeName:name,type,
      ...(text ? {kind:"text",text:{...text}} : {}),siblingIndex:pkg.design.layers.length,image:path,
      bounds:{...bounds},layoutBounds:{...bounds},exportBounds:{...bounds}});
    pkg.assets.push({...png,path,dataBase64:image});
  }
  for(let i=2;i<=6;i++) add(before,i);
  const after=structuredClone(before);
  after.exportedAt="2026-12-01T01:02:03.000Z";
  after.nodes[1].text.characters=after.design.layers[0].text.characters="New title";
  const img=PNG.sync.read(Buffer.from(png.dataBase64,"base64"));
  img.data[1]^=255;
  const image=PNG.sync.write(img).toString("base64");
  after.assets[1].dataBase64=image;
  const moving=after.design.layers[2];
  for(const b of [after.nodes[3].bounds,moving.bounds,moving.layoutBounds,moving.exportBounds]) b.x+=8;
  after.nodes.pop();after.design.layers.pop();after.assets.pop();
  add(after,7,image);
  return {before,after};
}
