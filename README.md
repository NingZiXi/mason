<div align="center">

![Mason Banner](./docs/banner_optimized.jpg)

# <img src="./public/logo.svg" height="48" style="vertical-align:bottom;margin-bottom:-10px;" /> Mason

**Open-source PCB stencil and jig generator — turn Gerber files into 3D-printable solder paste stencils and alignment jigs**
*Gerber parsing · Parametric CAD · Real-time 3D preview · Zero cloud dependency*

[🌐 Mason official website](https://ningzixi.github.io/mason/) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [📝 Changelog](https://github.com/NingZiXi/mason/releases) · [🐛 Report Issues](https://github.com/NingZiXi/mason/issues) · [👤 Author](https://github.com/NingZiXi)

[![CI](https://github.com/NingZiXi/mason/actions/workflows/ci.yml/badge.svg)](https://github.com/NingZiXi/mason/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-3E7D62.svg)](./LICENSE) [![Tauri 2](https://img.shields.io/badge/Tauri-2.x-24C8DB.svg)](https://tauri.app) [![Vue 3](https://img.shields.io/badge/Vue-3-42b883.svg)](https://vuejs.org) [![Rust](https://img.shields.io/badge/Rust-stable-DEA584.svg)](https://www.rust-lang.org) [![Python](https://img.shields.io/badge/Python-3.11%2B-3776AB.svg)](https://www.python.org) [![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-3E7D62)](#getting-started)

### ⬇️ Download

[![Windows](https://img.shields.io/badge/Windows-0078D4?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/NingZiXi/mason/releases/latest) [![macOS](https://img.shields.io/badge/macOS-222222?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/NingZiXi/mason/releases/latest) [![Linux](https://img.shields.io/badge/Linux-FCC624?style=for-the-badge&logo=linux&logoColor=black)](https://github.com/NingZiXi/mason/releases/latest)

> Prebuilt installers are available for all three platforms. Get the latest from [Releases](https://github.com/NingZiXi/mason/releases/latest).

</div>

> **macOS (Apple Silicon):** The app is not notarized by Apple. Copy Mason to Applications first. If macOS blocks it, follow the [macOS installation guide](docs/MACOS.md); only allow a download you trust from this project's Releases.

---

## 📌 Overview

**Mason** is a desktop application built with Tauri 2 + Python (build123d) that converts Gerber ZIP files exported from JLCPCB into 3D-printable solder paste printing tools. It offers two working modes covering different scenarios from prototyping to small-batch production:

- **Stencil Jig Mode** — Generates a PCB tray, B-side base, and A-side cover. The metal stencil is clamped between the base and cover, then the assembly drops onto the tray and is aligned by its four integral posts.
- **PCB Stencil Mode** — Directly generates an all-in-one stencil with a built-in PCB pocket based on the Paste Mask layer. Works independently without a jig, perfect for rapid prototyping.

The core design goal is a minimal workflow of "drag in Gerber → export STL", with sensible defaults that produce usable results out of the box.

---

## ✨ Features

### Gerber Parsing
- Auto-detects board outline layers (`.GKO` / `Edge.Cuts` / `.GM1`) and paste mask layers (`.GTP` / `.GBP`)
- Self-developed RS-274X parser supporting layer transform commands: `%LM` mirror, `%LR` rotation, `%LS` scaling
- Supports G02/G03 arcs, multi-line D-codes, and irregular board outline extraction
- Pad parsing covers circle / rectangle / obround / rounded rectangle / polygon / region fill aperture types
- Supports repeated-board arrays and mixed-board panels; choose the entire panel or a specific PCB
- In PCB Stencil mode, a missing or invalid outline is estimated from pad bounds, clearly marked and confirmed before export

### Stencil Jig Mode
- Four-part assembly: PCB tray at the bottom, followed by the B-side base, metal stencil, and A-side cover; four integral tray posts align the clamped assembly as it drops onto the tray
- Screws are placed only around the A/B frame perimeter. The four corners are alignment posts, not screws; perimeter screw spacing and M2.5/M3/M3.5/M4/M5 specs are configurable
- Jig size auto-calculated from stencil size (5mm steps); base and cover reusable for same-size PCBs
- Full irregular PCB outline reproduction with adjustable pocket clearance
- Double-sided paste printing: choose the print side, estimate relief areas from underside pads with an adjustable allowance, or draw rectangles, circles, and polygons. Generated areas are appended, preserve manual work, and can be undone. Check actual component outlines and set depth or through cuts individually or in batches. Merge selected areas with matching cut modes and depths into one enclosing rectangle, including the space between them; the tray retains bare-board support and thickens as needed.
- Off-centre stencils: when both sides, or several copies of a small board, are cut side by side on one stencil, photograph the stencil on paper and Mason finds each copy by matching the Gerber paste openings to the photo. The tray pocket moves and turns to hold the board under its openings, while the stencil and frames stay centred; offsets and rotation can also be entered by hand.

### PCB Stencil Mode
- All-in-one stencil: PCB outer frame + top PCB pocket (depth = PCB thickness) + thin stencil layer at pocket bottom
- Pad openings only penetrate the stencil layer, precisely aligned with board outline coordinates
- Pad squaring (obround → right-angle rectangle, matching stencil manufacturer process)
- Test-point filtering (on by default): combines Gerber purpose attributes, optional `FlyingProbeTesting.json` component/pin data, and isolated-circle geometry. Component pins, nearby circles and regular rows are protected; check the preview results.
- 2D aperture inspection: compare source pads, actual apertures and overlays, with automatic filtering reasons
- Manual apertures: edit only in Source pads; left-click or box-select to open, close or reset pads, right-drag to pan and scroll to zoom. Supports undo/redo and synchronization between panel and board scopes
- Aperture scaling: Set the default aperture scale (50–100%) in the sidebar. In 2D inspection, select pads on the canvas or use **Select by size** in the right-hand **Inspection tools** panel to select by original short edge or area. Drag the individual scale slider (50–200%) to see the outline live, then click Apply. Choose 100% for the original size, or Restore default so the pads follow the sidebar value again. Check new overlaps in the overlay.
- Post-processing options: dense pin staggering, large-hole grid
- Outer frame shape switchable between "follow board shape" and "rectangle", with adjustable corner radius
- Trapezoidal pick-and-place notch for easy PCB removal from the pocket

### General
- Real-time 3D preview (three.js) with background preheating of multiple parts, sub-second switching
- Fast STL generation and caching reduce initial loading and repeated parameter-editing delays
- Configuration presets: save current Default or custom settings as a new preset, update, rename or delete. Save, save as, or discard edits before switching. Restores the last selected saved preset at startup; presets exclude board dimensions, thickness and Gerber data
- Parameter undo/redo with buttons and shortcuts; continuous edits and linked changes are grouped
- Assembly preview with exploded view, PCB/stencil visibility, alignment posts, perimeter screws and nuts
- Clamping-area plan view and estimated screw/nut sizes, lengths and quantities
- Confirm unchecked metal stencil dimensions before export; closing unexported work prompts for confirmation
- First-use guides and system-aware light/dark theme
- Simplified Chinese / English / Japanese / Korean UI, with manual selection or system-language matching and English fallback
- STL / STEP export with custom folder names and automatic numbering for duplicates; the final folder is created only after all parts succeed, with temporary files cleaned up on failure

---

## 🛠️ Getting Started

### Prerequisites

| Tool | Version | Description |
| --- | --- | --- |
| Node.js | 20+ | Frontend build |
| Rust | 1.77+ | Tauri backend compilation |
| Python | 3.11+ | CAD geometry generation (dev mode) |

### Development Mode

```bash
# 1. Install Python dependencies
pip install -r python/requirements.txt

# 2. Install frontend dependencies and start
npm install
npm run tauri:dev
```

In development mode, the app auto-detects system Python (PATH / common install locations). If not detected or dependencies are missing, you can manually specify the path or use one-click install in the "Python Environment" card.

### Build & Release (Bundled Python Engine, Zero Configuration for End Users)

The release package embeds a complete Python + build123d/shapely/numpy runtime, so end users need to install nothing:

```bash
# 1. Build bundled Python runtime (~500MB)
npm run build:python-env

# 2. Package desktop app
npm run tauri:build
```

Installer artifacts are in `src-tauri/target/release/bundle/` (Windows: `.msi` / `.exe`).

> **Note**: `resources` must use array syntax `["resources/python-env"]`. Map syntax `{"resources/python-env/**/*": "python-env/"}` flattens the `site-packages` directory tree and breaks dependencies.

---

## 📖 Usage

### Stencil Jig Mode

1. Drag in a Gerber ZIP to auto-detect the board outline; select the entire panel or a board if panelized
2. Check PCB dimensions/thickness and enter the metal stencil’s actual outer length and width
3. (Optional) Adjust advanced parameters: screw spacing, tray thickness, pocket clearance, etc.
4. Preview the PCB tray (insert), B-side base, and A-side cover individually
5. Click "Export", choose a location and confirm the export name — STL / STEP files are saved in a subfolder with that name

### PCB Stencil Mode

1. Switch to "PCB Stencil" mode
2. Drag in a Gerber ZIP (must contain `.GTP` / `.GBP` paste mask layer)
3. Select stencil layer thickness preset (Resin 0.15mm / Standard 0.2mm / FDM 0.3mm)
4. (Optional) Adjust default aperture scale, frame width, outer corner radius, pick-and-place notch, etc.
5. Check aperture positions and filtering in 2D inspection, edit if needed, then review the 3D model
6. Export STL for slicing and printing, or STEP for further CAD editing

---

## 🏗️ Architecture

Mason uses a hybrid architecture of **Tauri 2 (Rust) + Vue 3 + Python (build123d)**:

```
┌────────────────────┐   IPC    ┌─────────────┐   spawn   ┌──────────────────┐
│  Vue 3 Frontend    │ ───────▶ │  Rust Backend│ ────────▶ │ Python CAD Engine│
│  three.js 3D View  │          │  Params JSON │           │ build123d+Shapely│
│  Pinia State       │ ◀─────── │  STL bytes   │ ◀──────── │ jig_generator.py │
└────────────────────┘          └─────────────┘           └──────────────────┘
```

- The frontend sends parameters through Tauri IPC; Rust schedules `python/jig_generator.py` to generate models
- Python runs as a persistent process (stdin/stdout line JSON protocol) to avoid repeated startup overhead
- STL cached in frontend by parameter hash; switching parts does not recompute; background preheating on app startup
- Thousand-pad stencils use a fast STL path (numpy directly generates triangle faces + OCC planar meshing), achieving second-level rendering performance

### Key Files

| Path | Description |
| --- | --- |
| `python/jig_generator.py` | CAD geometry generation: `build_base` / `build_insert` / `build_cover` / `build_stencil` |
| `src/lib/gerber/parser.ts` | RS-274X board outline parser |
| `src/lib/gerber/pads.ts` | Paste mask pad geometry extraction |
| `src/stores/config.ts` | Pinia global config state |
| `src/components/ModelPreview.vue` | three.js 3D preview and STL cache |
| `src/components/StencilForm.vue` | Stencil mode parameter panel |
| `src/components/ConfigForm.vue` | Jig mode parameter panel |
| `src-tauri/src/commands.rs` | Tauri IPC commands |
| `src-tauri/src/scad.rs` | Python persistent process manager |

---

## 🧪 Testing

The project includes frontend unit tests and Python geometry verification tests:

```bash
# Frontend: Gerber parser unit tests
npm test

# Frontend type checking
npx vue-tsc --noEmit

# Rust compilation check
cd src-tauri && cargo check

# Python geometry end-to-end verification (build123d)
python python/tests/run_all.py

python -m pip install pytest
python -m pytest python/test_jig_generator.py -q
```

Geometry verification covers screw layout, part geometry, irregular board outlines, stencil openings, notches, nut pockets, and component clearance. The separate pytest suite covers regressions such as per-pad aperture scaling.

CI runs all checks via GitHub Actions on every push / PR.

---

## 📁 Project Structure

```
mason/
├── .github/workflows/ci.yml          # CI: vitest + vue-tsc + cargo check + python tests
├── public/                           # Static assets (logo.svg)
├── scripts/build-python-env.ps1      # Bundled Python runtime build script
├── src/                              # Vue 3 frontend
│   ├── components/                   # Business components (ConfigForm / StencilForm / ModelPreview ...)
│   ├── composables/                  # useGerberOutline / useGerberStencil
│   ├── lib/gerber/                   # Self-developed Gerber parser + unit tests
│   ├── i18n/                         # Chinese / English / Japanese / Korean i18n
│   └── stores/                       # Pinia state management
├── src-tauri/                        # Rust backend (Tauri)
│   └── src/{commands,scad,python_detect,generation,error}.rs
├── python/
│   ├── jig_generator.py              # build123d CAD generation (base/insert/cover/stencil)
│   └── tests/                        # Geometry end-to-end tests
├── test_gerber/                      # Sample Gerber files
└── README.md
```

---

## ❓ FAQ

**Q: App shows "Python not detected" on startup?**
A: In development mode, the app probes PATH and standard install locations. If Python is in a custom path, manually specify `python.exe` in the "Python Environment" card — it must have `build123d`, `shapely`, and `numpy` installed. Release builds include a bundled engine, so this step is unnecessary.

**Q: Gerber ZIP parsing fails?**
A: Board outline detection relies on `.GKO` / `*Edge.Cuts*` / `.GM1` files; PCB Stencil mode requires a `.GTP` or `.GBP` paste mask layer. In that mode, a missing or invalid outline is estimated from pad bounds and must be checked before export. If parsing fails, check the actual layer files and extensions inside the ZIP.

**Q: Stencil pads don't align with PCB pads?**
A: Mason squares obround pads by default (matching stencil manufacturer process) and aligns to the PCB board outline center. If misalignment persists, check whether the Gerber coordinate system matches the outline layer.

**Q: Where are exported files?**
A: A subfolder with your export name is created in the selected directory. The name defaults to the imported filename and can be edited. All generated STL / STEP files go inside; a number is added if the name already exists, keeping previous files intact.

---

## 📄 License

[MIT](./LICENSE)

---

## 🙏 Acknowledgements

- [build123d](https://github.com/gumyr/build123d) — Python parametric CAD kernel
- [Tauri](https://tauri.app/) — Desktop app framework
- [Vue 3](https://vuejs.org/) / [Pinia](https://pinia.vuejs.org/) / [Element Plus](https://element-plus.org/) / [three.js](https://threejs.org/)
- [Shapely](https://github.com/shapely/shapely) — 2D geometry operations

---

<div align="center">

If you find this project helpful, please give it a ⭐ Star! Your support means a lot 🙏

[![Star History Chart](https://img.shields.io/github/stars/NingZiXi/mason?style=social)](https://github.com/NingZiXi/mason/stargazers)

</div>
