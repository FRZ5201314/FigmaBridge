import fs from "node:fs";
import { validateDesign } from "../src/protocol.js";

// 纯 Node 消费示例。不依赖设计工具、游戏引擎或常驻服务。
const result = validateDesign(JSON.parse(fs.readFileSync(process.argv[2],"utf8")));
const {selectedNodeName,rootBounds,layers} = result.design;
const text = result.nodes.filter(n=>n.type === "TEXT").map(n=>n.text?.characters);
// 用原文下标取片段。仅传详情时的截断文本不能代替完整包。
const byId = new Map(result.nodes.map(node=>[node.id,node]));
const textRuns = result.designSystem?.usages.flatMap(usage=>(usage.textRuns||[]).map(run=>({
  nodeId:usage.nodeId,characters:byId.get(usage.nodeId).text.characters.slice(run.start,run.end),
  ...run
})));
// 由节点树读取容器和子项规则，避免从切图边界倒推布局。
const layout = result.nodes.filter(n=>n.layout || n.layoutItem || n.constraints)
  .map(({id,parentId,layout,layoutItem,constraints})=>({id,parentId,layout,layoutItem,constraints}));
console.log(JSON.stringify({name:selectedNodeName,width:rootBounds.width,height:rootBounds.height,
  designSystem:result.designSystem,textRuns:textRuns?.length?textRuns:undefined,
  components:result.components,
  prototype:result.prototype,
  layout:layout.length ? layout : undefined,
  text,images:layers.map(layer=>({id:layer.nodeId,image:layer.image,x:layer.bounds.x-rootBounds.x,
    y:layer.bounds.y-rootBounds.y}))},null,2));
