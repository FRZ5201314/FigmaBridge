/** 隔离测试用的嵌套卡片，覆盖两个布局方向和同字体复用。 */
export function sampleCard() {
  return [
    {type:"FRAME",name:"Card",x:10,y:20,width:260,height:120,layout:"VERTICAL",gap:8,padding:12,radius:10,fill:"#F2F4FF"},
    {type:"TEXT",name:"Title",parent:0,width:220,height:24,text:"Hello",fontSize:16},
    {type:"FRAME",name:"Actions",parent:0,width:220,height:48,layout:"HORIZONTAL",padding:8,gap:8,fill:"#2266CC",radius:8},
    {type:"RECTANGLE",name:"Icon",parent:2,width:20,height:20,fill:"#FFCC55"},
    {type:"TEXT",name:"Label",parent:2,width:100,height:24,text:"Open",fill:"#FFFFFF"}
  ];
}

/** 模拟工厂先插入页面、再移动到父层。根据前一个兄弟的真实尺寸排布。 */
export function installCreationFixture(figma,page,target) {
  const created=[],fonts=[],lookup=figma.getNodeByIdAsync;
  function detach(node) {
    const list=node.parent.children;
    list.splice(list.indexOf(node),1);
  }
  function appendChild(node) {
    detach(node);
    node.parent=this;
    const last=this.children.at(-1);
    if (this.layoutMode!=="NONE") {
      node.x=last && this.layoutMode==="HORIZONTAL" ? last.x+last.width+this.itemSpacing : this.paddingLeft;
      node.y=last && this.layoutMode==="VERTICAL" ? last.y+last.height+this.itemSpacing : this.paddingTop;
    }
    this.children.push(node);
  }
  Object.assign(target,{layoutMode:"NONE",width:400,height:300,x:0,y:0,appendChild});
  function make(type) {
    const node={id:"77:"+(created.length+1),type,children:[],layoutMode:"NONE",parent:page,appendChild,
      resize(width,height) {Object.assign(this,{width,height});},
      get absoluteBoundingBox() {
        const origin=this.parent.absoluteBoundingBox || {x:0,y:0};
        return {x:origin.x+this.x,y:origin.y+this.y,width:this.width,height:this.height};
      },
      remove() {
        for (const child of [...this.children]) child.remove();
        detach(this);
        this.removed=true;
      }};
    created.push(node);
    page.children.push(node);
    return node;
  }
  figma.createFrame=()=>make("FRAME");
  figma.createText=()=>make("TEXT");
  figma.createRectangle=()=>make("RECTANGLE");
  figma.loadFontAsync=async font=>{fonts.push(font);};
  figma.getNodeByIdAsync=async id=>created.find(n=>n.id===id && !n.removed) || (id===target.id ? target : lookup(id));
  page.selection=[target];
  return {created,fonts};
}
