# FigmaBridge

[English](README.md) · [详细操作指南](docs/guide.zh-CN.md) · [设计包 v1](docs/protocol.md) · [安装与恢复](docs/install-recovery.md) · [MIT 许可](LICENSE)

**让 AI 通过本机 Figma Desktop 插件读取、修改和导出设计稿。** 用自然语言请智能体检查当前选区、预览一组文案修改，或把画框连同切图打包交付。插件通过本机 MCP 服务连接智能体，使用它无需安装 Unity。

| 迷你窗 · 核对连接并复制 Page ID | 导出中 · 查看进度或取消 |
|:---:|:---:|
| <img src="docs/images/mini-zh.webp" width="320" alt="迷你窗已连接，显示示例页面名称和复制 Page ID 按钮"> | <img src="docs/images/mini-export-zh.webp" width="320" alt="迷你窗显示 PNG 数量、体积、进度和取消导出按钮"> |

正式插件界面，使用模拟页面和进度。已有文件 ID 时可点 **迷你窗**。首次 **启用文件 ID** 会在当前文件中保存随机标识，需要编辑权限。只检查当前选区可以跳过这一步。

## 安装方式一 · 把仓库链接发给智能体

将下面这段话发给能在本机执行命令、配置 MCP 的智能体。你负责最后的插件导入、配对和授权。

```text
请帮我安装 https://github.com/FRZ5201314/FigmaBridge
检查 Git、Node.js 20+ 和 npm，克隆到固定目录，已有检出时保留本地修改。
在仓库根目录依次运行 npm ci --ignore-scripts、node src/cli.js setup 和 node src/cli.js doctor。
把 setup 输出的 figmabridge 配置合并到我的 MCP 客户端，保留其他配置。
告诉我 dist/manifest.json 的绝对路径和配对步骤。不要读取配对码或操作设计稿。
```

完成后跳到[连接插件](#连接插件)。

## 安装方式二 · 手动快速开始

安装 Git、Node.js 20+ 和 npm 后，在固定目录执行以下命令。

```sh
git clone https://github.com/FRZ5201314/FigmaBridge.git
cd FigmaBridge
npm ci --ignore-scripts
node src/cli.js setup
node src/cli.js doctor
```

`setup` 构建插件并打印带绝对路径的 MCP 配置。将 `figmabridge` 条目合并到客户端配置，需要重新查看时运行 `node src/cli.js config`。首次连接前 `doctor` 显示服务离线属正常情况。

### 连接插件

两种安装方式都在这里完成连接。下列命令在仓库根目录运行。

1. 重启 MCP 客户端。在 Figma Desktop 的 **Plugins → Development → Import plugin from manifest** 中选择 `dist/manifest.json`。已导入同 ID 插件时先核对路径。
2. 在允许访问的文件里选中一个画框，运行 **FigmaBridge**，展开 **AI Bridge**。在本机交互终端运行 `node src/cli.js pair`，Windows 和 macOS 会自动复制配对信息。只把配对信息粘贴到插件中，点击连接并保持插件打开。请勿把配对信息发给智能体。
3. 运行 `node src/cli.js doctor` 确认已连接。保持编辑和导出权限关闭，先试一次只读请求。

> 调用 `figma_status` 和 `figma_get_selection` 核对当前页面与选区，再调用 `figma_preflight_export`，设置 `fontGroupLimit=20` 和 `sliceLimit=3`，列出缺失字体和最大的三张切图。不要渲染、导出或修改。

- **修改**　让 AI 先预览，例如“把选中按钮里的文案改成‘立即下载’，只给我预览”。在插件中核对目标与变更，再授权应用一次。预览 120 秒后过期。
- **导出**　确认画框范围后，单独开启 **允许 AI 导出设计包**。`figma_export_design` 返回本机 `.figdesign.json` 路径。用完可关闭权限。
- **数据范围**　插件与服务通过本机回环地址通信。MCP 客户端可能向模型服务发送工具结果，处理业务稿前请检查客户端设置。

## 与 Figma 官方 MCP 的区别

| 工作流 | FigmaBridge | [官方桌面端](https://developers.figma.com/docs/figma-mcp-server/local-server-installation/) | [官方远程端](https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/) |
| --- | --- | --- | --- |
| 连接 | Figma Desktop 开发插件与本机服务配对，客户端使用 stdio | 在桌面端 Dev Mode 启用本机 HTTP 服务，需符合条件的 Dev 或 Full 席位 | 登录 Figma，连接托管服务，无需启动桌面端 |
| 读取 | 当前选区、页面和画框，检查图层、缺失字体与切图 | 选区或链接，获取设计上下文、元数据和截图 | 用链接定位文件或图层，获取设计上下文、变量和组件信息 |
| 修改画布 | 预览后单次授权，可改文案、创建图层、调整部分布局与样式 | 不支持写入画布 | 支持 [`use_figma` 写入画布](https://developers.figma.com/docs/figma-mcp-server/write-to-canvas/)，取决于客户端、账号权限和文件编辑权限 |
| 交付 | 单个 [v1 设计包](docs/protocol.md) 包含节点树、边界和 PNG，可离线交接与比较版本 | 为代码实现提供上下文、截图和本地素材 | 提供设计上下文、素材及可用的 Code Connect 映射 |

需要在插件里逐次确认修改、向下游交付完整设计包时，选 FigmaBridge。想直接从链接获取实现代码所需的上下文，可先看[官方工具清单](https://developers.figma.com/docs/figma-mcp-server/tools-and-prompts/)。

## 只需手动导出

**[下载插件 0.1.0](https://github.com/FRZ5201314/FigmaBridge/releases/download/v0.1.0/FigmaBridge-Plugin-v0.1.0.zip)** · [源码与 MCP 服务](https://github.com/FRZ5201314/FigmaBridge/releases/download/v0.1.0/FigmaBridge-Source-v0.1.0.zip) · [发布说明](https://github.com/FRZ5201314/FigmaBridge/releases/tag/v0.1.0)

完整解压插件 ZIP，保留同目录的 `code.js` 和 `ui.html`，按上面的开发插件菜单导入解压目录中的 `manifest.json`。选择画框，运行插件，检查倍率，点击 **导出预检**，再点 **导出设计包**。手动导出无需 Node.js 或配对。将完整 JSON 交给 [Figma2Unity 0.8.1](https://github.com/FRZ5201314/Figma2Unity/releases/tag/v0.8.1) 或其他 v1 读取工具。

| 选择画框，检查导出设置 | 预检切图和字体 |
|:---:|:---:|
| ![离线模式，已选择下载面板](docs/images/export-zh.webp) | ![预检面板显示一个缺字体的文字图层](docs/images/preflight-zh.webp) |

图中是正式插件面板与[公开样例](examples/progress.figdesign.json)的模拟选区。示例包含 9 个节点、7 个切图图层、8 张 PNG，其中一张用于进度条填充状态。要逐像素验收其他画框，请导出 1× 画框参考图。

### 先在本地试一个样例

```sh
node src/cli.js validate examples/progress.figdesign.json
node examples/inspect.js examples/progress.figdesign.json
```

[下载进度面板](examples/progress.figdesign.json) 含 9 个节点、7 个导出图层和 8 张 PNG。可以对照按钮内的文字、滑块填充图和百分比字段。[读取示例](examples/inspect.js) 展示了普通应用如何离线解析坐标和素材。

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
