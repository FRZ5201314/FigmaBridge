// 仅本机接收器会注册分片。旧包和 Figma 沙箱仍直接读写普通字符串。
var chunksByGetter;

/** 通过属性的实际读取函数识别接收器创建的分片，JSON 字段不能冒充内部缓存。 */
export function assetChunks(asset) {
  if (!chunksByGetter || !asset) return null;
  var property = Object.getOwnPropertyDescriptor(asset,"dataBase64");
  return property && chunksByGetter.get(property.get);
}

/** 保留原有字符串接口。只有调用方明确读取整张图片时才合并，赋值时立即弃用旧分片。 */
export function attachAssetChunks(asset,blocks) {
  if (!chunksByGetter) chunksByGetter = new WeakMap();
  function replace(value) {
    Object.defineProperty(this,"dataBase64",{value:value,writable:true,configurable:true,enumerable:true});
  }
  function read() {
    var value = blocks.join("");
    var property = Object.getOwnPropertyDescriptor(this,"dataBase64");
    if (property && property.get===read && property.configurable) replace.call(this,value);
    return value;
  }
  // 只提供按块读取的字符串，防止调用方在校验后修改底层字节。
  chunksByGetter.set(read,Object.freeze({length:blocks.length,read:function(index,limit) {
    return blocks[index].toString("latin1",0,limit);
  }}));
  Object.defineProperty(asset,"dataBase64",{get:read,set:replace,configurable:true,enumerable:true});
}
