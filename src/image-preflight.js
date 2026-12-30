import { z } from "zod";

// 单个图层可能包含多处填充、描边或混排区间，问题项数不受图层上限约束。
const count = z.number().int().nonnegative();
const imageSummary = z.object({
  nodes:count.max(10000),fills:count,strokes:count,unique:count,
  unassigned:count,unresolved:count,unreadable:count,affected:count.max(10000)
});

/** 仅接收目标子树的计数。旧插件漏报、范围不符和自相矛盾的结果均不可作为检查结论。 */
export function readImageSummary(value,nodeCount) {
  const parsed = imageSummary.safeParse(value);
  if (!parsed.success) throw new Error("Missing or invalid image reference summary. Reload the updated plugin.");
  const {nodes,fills,strokes,unique,unassigned,unresolved,unreadable,affected} = parsed.data;
  const paints = fills + strokes;
  const issues = unassigned + unresolved + unreadable;
  const assigned = paints - unassigned;
  // 查询按引用缓存。已确认无法解析的引用与可解析的引用至少各占一种。
  // 无法读取可能发生在识别画笔之前，不能把它全部算作已确认的图片。
  const minimumUnique = Number(unresolved>0) + Number(assigned-unresolved>unreadable);
  if (!Number.isSafeInteger(paints) || !Number.isSafeInteger(issues) ||
      (nodes!==0 && nodes!==nodeCount) || (!nodes && paints) ||
      affected>nodes || affected>issues || (!affected && issues) ||
      unresolved>assigned || unique>assigned || unique<minimumUnique)
    throw new Error("Image reference summary does not match the visible scope or issue counts.");
  return parsed.data;
}
