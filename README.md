# FigmaBridge

[简体中文](README.zh-CN.md) · [Design package v1](docs/protocol.md) · [Installation and recovery](docs/install-recovery.md) · [MIT license](LICENSE)

**Give your AI agent a local Figma Desktop plugin to read, edit and export designs.** Ask it to inspect a selection, preview copy changes or package a frame with its PNGs. The plugin connects to the agent through a local MCP service. Unity is optional.

| Mini window · check the connection and copy a Page ID | Export · track progress or cancel |
|:---:|:---:|
| <img src="docs/images/mini-en.webp" width="320" alt="Connected mini window with a sample page name and Copy Page ID button"> | <img src="docs/images/mini-export-en.webp" width="320" alt="Mini window with PNG count, size, progress and Cancel export button"> |

The released plugin UI shows a simulated page and export. Choose **Mini window** in a file with IDs enabled. **Enable IDs** saves a random identifier in the document and requires edit access. You can skip it to inspect the selection.

## Option 1 · Send the repository link to your agent

Paste this into an agent that can run local commands and configure MCP. You handle the plugin import, pairing and permissions.

```text
Help me install https://github.com/FRZ5201314/FigmaBridge
Check for Git, Node.js 20+ and npm. Clone into a permanent folder. Preserve any existing local changes.
From the repository root, run npm ci --ignore-scripts, node src/cli.js setup and node src/cli.js doctor in order.
Merge the figmabridge entry from setup into my MCP client. Keep all other settings.
Give me the absolute path to dist/manifest.json and the pairing steps. Do not read pairing data or access my designs.
```

Continue with [Connect the plugin](#connect-the-plugin).

## Option 2 · Manual quick start

Install Git, Node.js 20+ and npm. In a directory where you can keep the plugin, run these commands.

```sh
git clone https://github.com/FRZ5201314/FigmaBridge.git
cd FigmaBridge
npm ci --ignore-scripts
node src/cli.js setup
node src/cli.js doctor
```

`setup` builds the plugin and prints an MCP configuration with absolute paths. Merge the `figmabridge` entry into your client settings. Use `node src/cli.js config` to print it again. An offline service in `doctor` is normal before the first connection.

### Connect the plugin

Finish either installation here. Run the commands from the repository root.

1. Restart your MCP client. In Figma Desktop, choose **Plugins → Development → Import plugin from manifest** and select `dist/manifest.json`. If the same plugin ID is already installed, check its path first.
2. Select a frame you have permission to use, run **FigmaBridge** and expand **AI Bridge**. Run `node src/cli.js pair` in a local interactive terminal. Windows and macOS copy the pairing data automatically. Paste it only into the plugin, connect and keep it open. Never send pairing data to the agent.
3. Check the connection with `node src/cli.js doctor`. Leave edit and export permissions off and try this read-only request.

> Use `figma_status` and `figma_get_selection` to verify the page and selection. Run `figma_preflight_export` with `fontGroupLimit=20` and `sliceLimit=3`. List missing fonts and the three largest slices. Do not render, export or edit.

- **Edit** — Try “Preview changing the selected button label to ‘Download now’. Stop before applying.” Check the target and changes in the plugin, then authorize one application. The preview expires after 120 seconds.
- **Export** — Confirm the frames and enable **Allow AI export** separately. `figma_export_design` returns the local path to the `.figdesign.json` file. Turn the permission off when finished.
- **Data** — The plugin talks to the local service over loopback. Your MCP client may send tool results to a model provider. Check its settings before working with private files.

## How it compares with Figma’s official MCP servers

| Workflow | FigmaBridge | [Official desktop](https://developers.figma.com/docs/figma-mcp-server/local-server-installation/) | [Official remote](https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/) |
| --- | --- | --- | --- |
| Connect | Pair the Figma Desktop development plugin with a local service. The client uses stdio. | Enable local HTTP in Dev Mode with an eligible Dev or Full seat. | Sign in to Figma and connect to the hosted service. No desktop app required. |
| Read | Inspect a selection, page or frame. Check layers, missing fonts and slices. | Get design context, metadata and screenshots from a selection or link. | Use a file or layer link for design context, variables and component details. |
| Edit the canvas | Preview text, new layers or supported layout and style changes. Approve each plan once. | Canvas writes are unavailable. | [Write with `use_figma`](https://developers.figma.com/docs/figma-mcp-server/write-to-canvas/) with a supported client, eligible account and edit access. |
| Deliver | Share one [v1 package](docs/protocol.md) with a node tree, bounds and PNGs for offline use and revision comparison. | Use context, screenshots and local assets for implementation. | Use design context, assets and available Code Connect mappings. |

Choose FigmaBridge for in-plugin approvals and self-contained design packages. For link-based implementation work, see [Figma’s official tools](https://developers.figma.com/docs/figma-mcp-server/tools-and-prompts/).

## Manual export only

**[Download the plugin 0.1.0](https://github.com/FRZ5201314/FigmaBridge/releases/download/v0.1.0/FigmaBridge-Plugin-v0.1.0.zip)** · [MCP service and source](https://github.com/FRZ5201314/FigmaBridge/releases/download/v0.1.0/FigmaBridge-Source-v0.1.0.zip) · [Release notes](https://github.com/FRZ5201314/FigmaBridge/releases/tag/v0.1.0)

Extract the plugin ZIP with `code.js` and `ui.html` alongside `manifest.json`. Import that manifest through the Development menu above. Select a frame, run the plugin, check the scale and choose **Preflight**, then **Export design package**. Manual export needs no Node.js or pairing. Give the full JSON file to [Figma2Unity 0.8.1](https://github.com/FRZ5201314/Figma2Unity/releases/tag/v0.8.1) or another v1 reader.

| Select a frame and review settings | Check slices and fonts |
|:---:|:---:|
| ![The download frame selected in the offline panel](docs/images/export-en.webp) | ![Preflight flags one text layer with a missing font](docs/images/preflight-en.webp) |

The released plugin UI shows a simulated selection from the [public sample](examples/progress.figdesign.json). The sample has 9 nodes, 7 sliced layers and 8 PNGs, including the slider fill state. To compare a different frame pixel by pixel, include its 1× frame reference at export.

### Try a sample without Figma

```sh
node src/cli.js validate examples/progress.figdesign.json
node examples/inspect.js examples/progress.figdesign.json
```

The [progress panel](examples/progress.figdesign.json) has 9 nodes, 7 exported layers and 8 PNGs. Look for the button label, the slider fill and the percentage field. The [reader](examples/inspect.js) shows how to interpret the package without an MCP client.

## What the 22 MCP tools cover

| Task | Tools |
| --- | --- |
| Find the right document and frame | `figma_status`, `figma_get_selection`, `figma_resolve_id`, `figma_list_pages`, `figma_list_screens` |
| Understand the selection | `figma_get_screen_details`, `figma_render_screens`, `figma_analyze_screen`, `figma_list_resources` |
| Estimate and export | `figma_preflight_export`, `figma_export_design` |
| Compare and transfer revisions | `figma_compare_designs`, `figma_create_delta`, `figma_restore_delta` |
| Edit one layer or 2–20 layers | `figma_preview_edit`, `figma_apply_edit`, `figma_preview_batch_edit`, `figma_apply_batch_edit` |
| Create layers or adjust layout, instances and fills | `figma_preview_create`, `figma_apply_create`, `figma_preview_adjust`, `figma_apply_adjust` |

Review the preview in Figma. Each apply operation requires authorization for the same target and plan within 120 seconds. If interrupted, inspect the affected layers before retrying. Batch edits can partially succeed.

## Compare and transfer revisions

For two full exports of the same source, run the following with your own filenames. Choose new output paths.

```sh
node src/cli.js compare before.figdesign.json after.figdesign.json
node src/cli.js delta before.figdesign.json after.figdesign.json change.figdelta.json
node src/cli.js restore before.figdesign.json change.figdelta.json restored.figdesign.json
```

Keep the exact baseline. A delta reuses unchanged PNGs after export and may exceed the full package for small designs. Send the restored full file to a v1 consumer. Asset paths are logical keys within the package.

## Limits and troubleshooting

- Split large designs by frame. Each export supports up to 10,000 visible nodes including the root. The default service request limit is 256 MiB. Preflight estimates uncompressed pixel data, so actual transfer size can differ.
- The desktop plugin connects to `localhost:45814`. Figma2Unity uses its own service on `45813`. Run `node src/cli.js doctor` if the panel reports a mismatch. Finish active work, close MCP clients, stop the service with `node src/cli.js stop`, rebuild with `setup` and reopen the plugin.
- Keep pairing data, screenshots, design exports and local service files out of Git. Review what your MCP client sends to its AI provider. An exported background may include nearby artwork.
- Layout and prototype metadata describe the source design. Each consumer decides how to implement fonts, controls, layout and navigation. Check remote styles and variable modes against the actual document.
- Run `npm test` for the Node suite. It builds the plugin and uses simulated Figma hosts. See the [detailed Chinese guide](docs/guide.zh-CN.md), [verification notes](docs/install-recovery.md) and [changelog](CHANGELOG.md) for tested combinations and gaps.

The original reading, slicing, pairing and semantic analysis code came from Figma2Unity. Both projects use the [MIT license](LICENSE).
