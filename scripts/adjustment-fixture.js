import { installCreationFixture } from "./creation-fixture.js";

/** 合成普通画框、水平布局、保留圆角变量的矩形、当前页主组件与文件内样式。 */
export function installAdjustments(figma,page) {
  const root={type:"FRAME",id:"75:1",name:"Panel",children:[],parent:page,
    absoluteBoundingBox:{x:0,y:0,width:400,height:300}};
  page.children.push(root);
  const {created}=installCreationFixture(figma,page,root);
  const flow=figma.createFrame();
  root.appendChild(flow);
  Object.assign(flow,{name:"Row",layoutMode:"HORIZONTAL",width:200,height:64,x:12,y:12,
    itemSpacing:4,paddingLeft:8,paddingRight:12,paddingTop:8,paddingBottom:12,layoutWrap:"NO_WRAP",
    primaryAxisSizingMode:"FIXED",counterAxisSizingMode:"FIXED",boundVariables:{paddingTop:{id:"inset"}}});
  const rect=figma.createRectangle(), next=figma.createRectangle();
  const solid={type:"SOLID",color:{r:1,g:.5,b:0}};
  for(const child of [rect,next]) {
    Object.assign(child,{width:24,height:30,name:"Square",cornerRadius:6,opacity:.85,
      boundVariables:{topLeftRadius:{id:"radius"}},fillStyleId:"",fills:[solid]});
    flow.appendChild(child);
  }
  const component=figma.createFrame();
  Object.assign(component,{type:"COMPONENT",name:"Chip",width:100,height:28,remote:false,fills:[solid],
    createInstance(){
      const instance=figma.createFrame();
      return Object.assign(instance,{type:"INSTANCE",name:"Chip",width:this.width,height:this.height,
        getMainComponentAsync:async()=>component});
    }});
  const style={id:"paint-1",name:"Ocean",type:"PAINT",remote:false,
    paints:[{type:"SOLID",color:{r:0,g:.2,b:.6},opacity:.9,boundVariables:{color:{id:"blue"}}}]};
  const styles=[style,{...style,id:"paint-2"},{...style,id:"paint-remote",remote:true}];
  const components=[component,{...component,id:"off-page",parent:{type:"PAGE"}},{...component,id:"remote",remote:true}];
  page.findAllWithCriteria=()=>components;
  figma.getLocalPaintStylesAsync=async()=>styles;
  figma.getStyleByIdAsync=async id=>styles.find(s=>s.id===id);
  let current=rect.fills;
  Object.defineProperty(rect,"fills",{get(){return current;},set(value){current=value;this.fillStyleId="";}});
  rect.setFillStyleIdAsync=async function(id){
    current=(await figma.getStyleByIdAsync(id)).paints;
    this.fillStyleId=id;
  };
  const select=target=>{page.selection=[target];};
  return {root,flow,rect,next,component,components,style,styles,created,select};
}
