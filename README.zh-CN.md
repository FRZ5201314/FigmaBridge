# FigmaBridge

[English](README.md) · [详细操作指南](docs/guide.zh-CN.md) · [设计包 v1](docs/protocol.md) · [安装与恢复](docs/install-recovery.md) · [MIT 许可](LICENSE)

从 Figma Desktop 导出一份包含图层、坐标和 PNG 的 `.figdesign.json`。手动交付只需桌面插件。需要 AI 检查图层、批量预检或审核设计修改时，再安装本机 MCP 服务。

**[下载桌面插件 0.1.0](https://github.com/FRZ5201314/FigmaBridge/releases/download/v0.1.0/FigmaBridge-Plugin-v0.1.0.zip)**　·　[AI 服务与源码](https://github.com/FRZ5201314/FigmaBridge/releases/download/v0.1.0/FigmaBridge-Source-v0.1.0.zip)　·　[发布说明](https://github.com/FRZ5201314/FigmaBridge/releases/tag/v0.1.0)

## 从选区到设计包

1. 将插件 ZIP 完整解压到固定目录。在 **Plugins → Development → Import plugin from manifest** 中选择 `manifest.json`，保留同目录的 `code.js` 与 `ui.html`。
2. 选中一个画框，运行 **FigmaBridge**。核对选区名称与倍率，点击 **导出预检**，查看切图数量、最大尺寸和缺失字体。预估体积按未压缩像素计算。
3. 点击 **导出设计包**。手动导出无需配对，可保持两个 AI 权限关闭。将完整 JSON 交给 [Figma2Unity 0.8.0](https://github.com/FRZ5201314/Figma2Unity/releases/tag/v0.8.0) 或其他支持[设计包 v1](docs/protocol.md) 的工具。

| 选择画框，检查导出设置 | 预检切图和字体 |
|:---:|:---:|
| ![离线模式，已选择下载面板](docs/images/export-zh.webp) | ![预检面板显示一个缺字体的文字图层](docs/images/preflight-zh.webp) |

图中是正式插件面板与[公开样例](examples/progress.figdesign.json)的模拟选区。示例包含 9 个节点、7 个切图图层、8 张 PNG，其中一张用于进度条填充状态。要逐像素验收其他画框，请导出 1× 画框参考图。

<details>
<summary>如何选择手动导出、命令行或 AI 助手</summary>

| 想做什么 | 需要什么 | 得到什么 |
| --- | --- | --- |
| 体验样例、比较两版设计 | Node.js 20+ 和 npm | 不用打开 Figma 就能查看本地报告 |
| 手动导出一个画框 | 在 Figma Desktop 中安装构建好的插件 | 包含节点树、图层边界和 PNG 的 JSON 文件 |
| 让 AI 读取设计 | 插件、已配对的本机服务和 MCP 客户端 | 选区、页面、图层、组件、样式及导出预检 |
| 让 AI 调整设计 | 已连接的插件与本次操作授权 | 审核后修改文案、创建可编辑图层或调整支持的布局与样式 |

</details>

## 从源码安装 MCP 服务

准备 Node.js 20 或更高版本和 npm。在 0.1.0 源码根目录执行以下命令。也可解压 `FigmaBridge-Source-v0.1.0.zip` 后进入项目目录。

```sh
npm ci --ignore-scripts
node src/cli.js setup
node src/cli.js doctor
```

`setup` 生成 `dist/manifest.json` 并打印带绝对路径的 MCP 配置。`doctor` 检查构建产物和依赖。首次配对前，本机服务显示离线属正常情况。

### 先在本地试一个样例

```sh
node src/cli.js validate examples/progress.figdesign.json
node examples/inspect.js examples/progress.figdesign.json
```

[下载进度面板](examples/progress.figdesign.json) 含 9 个节点、7 个导出图层和 8 张 PNG。可以对照按钮内的文字、滑块填充图和百分比字段。[读取示例](examples/inspect.js) 展示了普通应用如何离线解析坐标和素材。

### 手动导出画框

1. 在 Figma Desktop 选择 **Plugins → Development → Import plugin from manifest**，打开生成的 `dist/manifest.json`。如果以前导入过同一 ID 的开发插件，先核对清单路径。
2. 打开有权使用的设计稿，单选一个画框并运行 **FigmaBridge**。在面板中核对选区、倍率、缺失字体和最大切图。
3. 点击 **导出设计包**。静态画面可选择保留原稿背景。只有接收端支持实时处理时才分离背景效果。手动导出无需配对。

### 接入 AI 助手

1. 将 `node src/cli.js config` 输出的配置合并到 MCP 客户端，然后重启客户端。从仓库根目录运行且支持项目级配置的客户端也可直接使用 [项目配置](.mcp.json)。
2. 在本机交互终端执行 `node src/cli.js pair`。Windows 和 macOS 会将配对信息复制到剪贴板。只粘贴到插件的 **AI Bridge** 面板，连接后保持插件打开。
3. 用 `node src/cli.js doctor` 查看桌面连接状态。让助手先调用 `figma_status` 和 `figma_get_selection`，核对当前窗口和目标画框。

可以先试这条指令。

> 请检查当前选中的画框，概括图层结构，列出缺失字体和体积最大的三张切图。只做预检，不渲染、不导出、不修改设计稿。

`figma_preflight_export` 可估算工作量。确认范围并在面板允许 AI 导出后，`figma_export_design` 每次写入一个完整设计包并返回本地路径。

## 22 个 MCP 工具

| 用途 | 工具 |
| --- | --- |
| 确认文件、页面和画框 | `figma_status`、`figma_get_selection`、`figma_resolve_id`、`figma_list_pages`、`figma_list_screens` |
| 查看图层、预览和复用资源 | `figma_get_screen_details`、`figma_render_screens`、`figma_analyze_screen`、`figma_list_resources` |
| 预检和导出 | `figma_preflight_export`、`figma_export_design` |
| 比较版本、生成和还原增量 | `figma_compare_designs`、`figma_create_delta`、`figma_restore_delta` |
| 单层或 2–20 层的改名与纯文本替换 | `figma_preview_edit`、`figma_apply_edit`、`figma_preview_batch_edit`、`figma_apply_batch_edit` |
| 创建图层、调整布局、插入实例和绑定填充样式 | `figma_preview_create`、`figma_apply_create`、`figma_preview_adjust`、`figma_apply_adjust` |

先核对预览，再在 Figma 中按操作类型授权。提交时使用相同的目标和计划，计划有效期为两分钟。批量编辑可能部分成功，中断后先逐层读回结果。

## 比较和交付两个版本

准备同一来源的两次完整导出，把命令中的文件名替换为实际路径。输出文件要选新路径。

```sh
node src/cli.js compare before.figdesign.json after.figdesign.json
node src/cli.js delta before.figdesign.json after.figdesign.json change.figdelta.json
node src/cli.js restore before.figdesign.json change.figdelta.json restored.figdesign.json
```

请保留生成增量时使用的原始基线。增量在完整导出后复用已交付的 PNG，小文件可能因索引开销变大。向 v1 消费端交付还原后的完整文件。包内素材路径只用作资源标识。

## 限制与排查

- 复杂设计按画框拆分。单次导出含根节点最多 10,000 个可见节点，服务请求默认上限 256 MiB。预检估算的是未压缩像素体积，实际传输大小会有差异。
- 桌面插件连接 `localhost:45814`，Unity 端独立使用 `45813`。出现版本不一致时先运行 `node src/cli.js doctor`。待任务完成后退出 MCP 客户端，用 `node src/cli.js stop` 停止服务，重新执行 `setup` 并重开插件。
- 请勿提交配对信息、截图、设计包或本机服务文件。确认 MCP 客户端会把哪些内容发给 AI 服务商。保留原稿背景时还要核对邻近图层是否出现在切图里。
- 布局和原型元数据描述设计原稿。字体、控件、布局和导航由接收端实现。远程样式和变量的多模式效果需要结合实际文档验收。
- 运行 `npm test` 构建插件并执行 Node 测试。自动化测试使用模拟 Figma 宿主。已验证的组合及范围见[详细指南](docs/guide.zh-CN.md)、[安装与恢复](docs/install-recovery.md)和[变更记录](CHANGELOG.md)。

最初的读取、切图、配对和语义分析代码来自 Figma2Unity。两个项目均采用 [MIT 许可](LICENSE)。
