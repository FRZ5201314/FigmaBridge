// 逐批累计下载提示，避免为了显示计数再展开一整份变量或组件清单。
function countMetadata(summary,field,items) {
  switch (field) {
    case "designSystem.variables":
    case "designSystem.styles":
    case "designSystem.collections": {
      const key=field.split(".")[1];
      summary[key]=(summary[key]||0)+items.length;
      summary.missing ||= items.some(item=>item.unresolved);
      break;
    }
    case "designSystem.usages":
      summary.runs=(summary.runs||0)+items.reduce((n,u)=>n+(u.textRuns?.length||0),0);
      summary.missing ||= items.some(u=>u.textRunsUnavailable || u.bindings.some(b=>b.unresolved) ||
        u.styles.some(s=>s.mixed && (!u.textRuns || !["text","fill"].includes(s.field))));
      break;
    case "components.definitions":
      summary.definitions=(summary.definitions||0)+items.length;
      summary.incomplete ||= items.some(d=>d.unresolved);
      break;
    case "components.usages":
      summary.incomplete ||= items.some(u=>u.unresolved || u.propertiesUnavailable ||
        u.overridesUnavailable || u.exposedUnavailable || u.omittedOverrides);
      break;
    case "prototype.reactions":
      summary.reactions=(summary.reactions||0)+items.length;
      break;
  }
}

const rowFailure=()=>tr("面板接收清单失败，请重新导出。","Metadata transfer failed. Please retry the export.");

/** 单批必须是完整 JSON 数组。分离请求使用单行首部，不能拼入未转义的换行。 */
function receiveRows(message) {
  const {requestId,agent,turn,field,offset,count,json}=message, job=output;
  if (!job || job.requestId!==requestId || job.agent!==agent || job.packing || job.sending ||
      job.stopped || turn<=(job.rowTurn||0)) return;
  clearRenderWait(job);
  const reply={type:"accept-rows",requestId,agent,turn,field,received:-1};
  try {
    const lists=job.lists ||= new Map();
    const group=lists.get(field) || {count:0,parts:[]};
    if (!exportRowFields.includes(field) || !Number.isSafeInteger(turn) || offset!==group.count ||
        !Number.isInteger(count) || count<1 || count>exportRowBatch || typeof json!=="string" ||
        json[0]!=="[" || !json.endsWith("]") || /[\r\n]/.test(json)) throw new Error("Invalid metadata");
    const items=JSON.parse(json);
    if (!Array.isArray(items) || items.length!==count) throw new Error("Invalid count");
    if (field==="assets") {
      // 最后还需核对每张图片长度并按路径嵌入正文。
      group.parts.push(...items);
    } else {
      if (!agent) countMetadata(job.summary ||= {},field,items);
      group.parts.push(new Blob([group.count ? "," : "[",json.slice(1,-1)]));
    }
    group.count+=count;
    lists.set(field,group);
    job.rowTurn=turn;
    job.rowCount=(job.rowCount||0)+count;
    statusBox.textContent=tr("面板已接收清单 · ","Metadata received · ")+job.rowCount;
    reply.received=group.count;
  } catch (_) {
    job.listFailed=true;
    job.lists=null;
  }
  sendPluginMessage(reply);
}

/** 只在全部行数与最终声明匹配时组包。普通小清单沿用原数组。 */
function prepareRows(job,pkg) {
  if (job.listFailed || !pkg) return false;
  const lists=job.lists;
  try {
    for (const name of exportRowFields) {
      const {owner,key}=exportRowField(pkg,name);
      const count=owner?.[key], group=lists?.get(name);
      if (!group && typeof count!=="number") continue;
      if (!group || group.count!==count) return false;
      if (name==="assets") owner[key]=group.parts;
      else {
        const fields=job.fields ||= new Map();
        if (!fields.has(owner)) fields.set(owner,new Map());
        fields.get(owner).set(key,new Blob([...group.parts,"]"]));
      }
    }
    return true;
  } catch (_) {
    return false;
  } finally {
    job.lists=null;
  }
}

/** 密集小图按连续区间读回。每组最多 512 张、512 KiB，避免每张图片单独切一个 Blob。 */
async function compactImages(pkg,job) {
  const groups=new Map(), assets=pkg.assets;
  let offset=0;
  for (let i=0;i<assets.length;) {
    const start=i;
    let end=offset;
    while (i<assets.length && i-start<512 && assets[i].dataBase64<=4096 && end-offset+assets[i].dataBase64<=512*1024)
      end+=assets[i++].dataBase64;
    // 参考图、大图和零散小图仍按原偏移直接引用 Blob。
    if (i===start) {
      offset+=assets[i++].dataBase64;
      continue;
    }
    if (i-start<32) {
      offset=end;
      continue;
    }
    const text=await job.images.slice(offset,end).text();
    if (job.stopped || job!==output) throw new Error("cancelled");
    let pos=0;
    const batch=assets.slice(start,i).map(asset=>{
      const dataBase64=text.slice(pos,pos+asset.dataBase64);
      pos+=asset.dataBase64;
      return {...asset,dataBase64};
    });
    groups.set(start,{next:i,end,blob:new Blob([JSON.stringify(batch).slice(1,-1)])});
    offset=end;
  }
  return groups;
}
