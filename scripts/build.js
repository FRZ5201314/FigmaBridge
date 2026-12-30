import { fileURLToPath } from "node:url";
import { writePluginFiles } from "./plugin-output.js";
import { pluginFiles } from "./plugin-source.js";

// 仅构建和安装入口写入 dist，诊断可直接比对内存中的构建结果。
writePluginFiles(fileURLToPath(new URL("../dist/", import.meta.url)),pluginFiles);
