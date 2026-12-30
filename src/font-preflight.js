import { z } from "zod";

const count = z.number().int().min(0).max(10000);
const fontSummary = z.object({
  total:count,missing:count,unknown:count,mixed:count,mixedMissing:count,unnamedMissing:count,
  faceCount:count,groupsTruncated:z.boolean(),
  groups:z.array(z.object({
    family:z.string().min(1).max(64),style:z.string().min(1).max(48),
    count:count.min(1),labelTruncated:z.boolean()
  })).max(20)
});

/** 只转发允许的计数和字体标签。旧插件未返回统计时不能当作没有缺失。 */
export function readFontSummary(value,nodes,limit) {
  const parsed = fontSummary.safeParse(value);
  if (!parsed.success) throw new Error("Missing or invalid font summary. Reload the updated plugin.");
  const data = parsed.data;
  const {total,missing,unknown,mixed,mixedMissing,unnamedMissing,faceCount,groups} = data;
  const named = missing-mixedMissing-unnamedMissing;
  if (total>nodes || missing+unknown>total || mixedMissing>mixed || mixed-mixedMissing>total-missing ||
      faceCount>named || (named>0 && !faceCount) || groups.length!==Math.min(faceCount,limit) ||
      data.groupsTruncated!==(faceCount>limit))
    throw new Error("Font summary does not match the node counts or requested limit.");

  let remaining = named, previous = named;
  const seen = new Set();
  for (const row of groups) {
    // 不同的长名称截短后可能相同，完整标签才可以作为去重依据。
    const key = JSON.stringify([row.family,row.style]);
    if (row.count>previous || !row.family.isWellFormed() || !row.style.isWellFormed() ||
        (row.labelTruncated ? !hasShortLabel(row.family,64) && !hasShortLabel(row.style,48) : seen.has(key)))
      throw new Error("Unexpected font labels, duplicates or order.");
    if (!row.labelTruncated) seen.add(key);
    remaining -= row.count;
    previous = row.count;
  }
  // 未返回的每组至少有一层，也不能多于已返回的最后一组。
  const rest = faceCount-groups.length;
  if (remaining<rest || remaining>rest*previous)
    throw new Error("Font groups do not match the missing layer count.");
  return data;
}

function hasShortLabel(value,limit) {
  // 面板和插件均保留末尾 12 个代码单元，切到代理对时前后各可少一个。
  return value.length>=limit-2 && (value[limit-13]==="…" || value[limit-14]==="…");
}
