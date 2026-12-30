import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../",import.meta.url));
const files = ["package.json","package-lock.json","scripts/build.js","scripts/plugin-source.js","scripts/plugin-output.js"];
for (const dir of ["src","plugin","plugin/src"]) {
  for (const file of fs.readdirSync(path.join(root,dir),{withFileTypes:true})) {
    if (file.isFile() && /^[\w-]+\.(?:js|html|json)$/.test(file.name)) files.push(dir+"/"+file.name);
  }
}
files.sort();

/** 开发分支可以共用包版本。根据实际执行的源码区分构建，忽略检出路径、时间和换行风格。 */
export function buildVersion(read = file=>fs.readFileSync(path.join(root,file),"utf8")) {
  const hash = createHash("sha256");
  for (const file of files) hash.update(JSON.stringify([file,read(file).replace(/\r\n/g,"\n")]));
  return JSON.parse(read("package.json")).version + "+" + hash.digest("hex").slice(0,16);
}

export const BUILD_VERSION = buildVersion();
