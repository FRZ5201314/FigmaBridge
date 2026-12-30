# FigmaBridge

[简体中文](README.zh-CN.md) · [Design package v1](docs/protocol.md) · [Installation and recovery](docs/install-recovery.md) · [MIT license](LICENSE)

Export one `.figdesign.json` file from Figma Desktop with layers, bounds and PNGs. The desktop plugin handles manual handoff on its own. Add the local MCP service for AI-assisted inspection, export planning and reviewed edits.

**[Download the plugin 0.1.0](https://github.com/FRZ5201314/FigmaBridge/releases/download/v0.1.0/FigmaBridge-Plugin-v0.1.0.zip)** · [MCP service and source](https://github.com/FRZ5201314/FigmaBridge/releases/download/v0.1.0/FigmaBridge-Source-v0.1.0.zip) · [Release notes](https://github.com/FRZ5201314/FigmaBridge/releases/tag/v0.1.0)

## From selection to package

1. Extract the plugin ZIP to a permanent folder. In **Plugins → Development → Import plugin from manifest**, select `manifest.json`. Keep `code.js` and `ui.html` alongside it.
2. Select a frame and run **FigmaBridge**. Check the selection and image scale. Choose **Preflight** to see slice counts, the largest image and missing fonts. The size estimate uses uncompressed pixels.
3. Choose **Export design package**. Manual export works without pairing. Both AI permissions can stay off. Give the complete JSON file to [Figma2Unity 0.8.0](https://github.com/FRZ5201314/Figma2Unity/releases/tag/v0.8.0) or another [v1 reader](docs/protocol.md).

| Select a frame and review settings | Check slices and fonts |
|:---:|:---:|
| ![The download frame selected in the offline panel](docs/images/export-en.webp) | ![Preflight flags one text layer with a missing font](docs/images/preflight-en.webp) |

The released plugin UI shows a simulated selection from the [public sample](examples/progress.figdesign.json). The sample has 9 nodes, 7 sliced layers and 8 PNGs, including the slider fill state. To compare a different frame pixel by pixel, include its 1× frame reference at export.

<details>
<summary>Choose between manual export, the CLI and an AI assistant</summary>

| Goal | What you need | What you get |
| --- | --- | --- |
| Inspect a sample or compare two exports | Node.js 20+ and npm | A local report, without opening Figma |
| Export a frame manually | The built plugin in Figma Desktop | A self-contained JSON file with the node tree, layer bounds and PNGs |
| Let an AI assistant inspect a design | The plugin, a paired local service and an MCP client | Tools for selection, pages, layers, components, styles and export estimates |
| Change a design | A connected plugin and approval for the exact operation | Reviewed text edits, new editable layers or supported layout and style changes |

</details>

## Set up the MCP service from source

From the root of the 0.1.0 source tree, run these commands with Node.js 20 or later and npm. You can also extract `FigmaBridge-Source-v0.1.0.zip` and use its project folder.

```sh
npm ci --ignore-scripts
node src/cli.js setup
node src/cli.js doctor
```

`setup` builds `dist/manifest.json` and prints an MCP configuration with absolute paths. `doctor` checks the build and dependencies. An offline service is normal before pairing.

### Try a sample without Figma

```sh
node src/cli.js validate examples/progress.figdesign.json
node examples/inspect.js examples/progress.figdesign.json
```

The [progress panel](examples/progress.figdesign.json) has 9 nodes, 7 exported layers and 8 PNGs. Look for the button label, the slider fill and the percentage field. The [reader](examples/inspect.js) shows how to interpret the package without an MCP client.

### Export from a source build

1. In Figma Desktop, open **Plugins → Development → Import plugin from manifest** and select the generated `dist/manifest.json`. If an older development plugin shares the same ID, check its manifest path first.
2. Open a design you can use, select one frame and run **FigmaBridge**. Check the selection, scale, missing fonts and largest images in the panel.
3. Choose **Export design package**. Keep the original background for a static render. Use separate background effects only when the consumer supports them. Manual export works without pairing.

### Connect an AI client

1. Copy the configuration printed by `node src/cli.js config` into your MCP client and restart the client. Clients launched from the repository root can also use [the project configuration](.mcp.json).
2. Run `node src/cli.js pair` in a local interactive terminal. Windows and macOS copy the pairing data to your clipboard. Paste it only into the plugin's **AI Bridge** panel, connect and leave the plugin open.
3. Check `node src/cli.js doctor` for a connected desktop. Ask the assistant to call `figma_status` and `figma_get_selection` to verify the window and frame.

Try this first request.

> Inspect the selected frame. Summarize its layers, missing fonts and three largest slices. Do not render, export or change the design.

Use `figma_preflight_export` to check fonts and images before rendering. Once you approve the scope and enable AI export in the panel, `figma_export_design` writes one complete package and returns its local path.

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
