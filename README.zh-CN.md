<div align="center">

![Mason Banner](./docs/banner_optimized.jpg)

# <img src="./public/logo.svg" height="48" style="vertical-align:bottom;margin-bottom:-10px;" /> Mason 泥瓦匠

**开源 PCB 钢网与夹具生成器 — 从 Gerber 文件生成可 3D 打印的锡膏钢网与定位夹具**
*Gerber 解析 · 参数化 CAD · 实时 3D 预览 · 零云依赖*

[🌐 Mason 泥瓦匠官网](https://ningzixi.github.io/mason/) · [English](README.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [📝 更新日志](https://github.com/NingZiXi/mason/releases) · [🐛 反馈问题](https://github.com/NingZiXi/mason/issues) · [👤 作者主页](https://github.com/NingZiXi)

[![CI](https://github.com/NingZiXi/mason/actions/workflows/ci.yml/badge.svg)](https://github.com/NingZiXi/mason/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-3E7D62.svg)](./LICENSE) [![Tauri 2](https://img.shields.io/badge/Tauri-2.x-24C8DB.svg)](https://tauri.app) [![Vue 3](https://img.shields.io/badge/Vue-3-42b883.svg)](https://vuejs.org) [![Rust](https://img.shields.io/badge/Rust-stable-DEA584.svg)](https://www.rust-lang.org) [![Python](https://img.shields.io/badge/Python-3.11%2B-3776AB.svg)](https://www.python.org) [![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-3E7D62)](#快速开始)

### ⬇️ 下载安装包

[![Windows](https://img.shields.io/badge/Windows-0078D4?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/NingZiXi/mason/releases/latest) [![macOS](https://img.shields.io/badge/macOS-222222?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/NingZiXi/mason/releases/latest) [![Linux](https://img.shields.io/badge/Linux-FCC624?style=for-the-badge&logo=linux&logoColor=black)](https://github.com/NingZiXi/mason/releases/latest)

> 三个平台均提供预编译安装包，前往 [Releases](https://github.com/NingZiXi/mason/releases/latest) 下载对应版本。

</div>

> **macOS（Apple Silicon）：** 应用尚未经过苹果公证。请先将 Mason 拖入「应用程序」；若系统阻止打开，请参阅 [macOS 安装说明](docs/MACOS.md)。仅允许从本项目 Releases 下载并确认可信的安装包。

---

## 📌 概述

Mason 是一款基于 Tauri 2 + Python (build123d) 的桌面应用，能将嘉立创 / JLCPCB 导出的 Gerber ZIP 文件直接转换为可 3D 打印的锡膏印刷工具。它提供两种工作模式，覆盖从原型验证到小批量生产的不同场景：

- **钢网夹具模式 (Jig)** — 生成 PCB 托盘、B 面底座和 A 面顶盖；金属钢网夹在底座与顶盖之间，再通过托盘上的四根定位柱定位落下进行印刷
- **PCB 钢网模式 (Stencil)** — 直接根据锡膏层 (Paste Mask) 生成自带 PCB 卡槽的一体式钢网，独立使用无需夹具，适合快速原型

核心设计目标是「拖入 Gerber → 导出 STL」的极简工作流，默认参数即可产出可用结果。

---

## ✨ 特性

### Gerber 解析
- 自动识别板框层 (`.GKO` / `Edge.Cuts` / `.GM1`) 与锡膏层 (`.GTP` / `.GBP`)
- 自研 RS-274X 解析器，支持 `%LM` 镜像、`%LR` 旋转、`%LS` 缩放等图层变换命令
- 支持 G02/G03 弧线、多行 D 码、异形板框轮廓提取
- 焊盘解析覆盖圆形 / 矩形 / 长圆形 / 圆角矩形 / 多边形 / 区域填充等光圈类型
- 拼版识别支持相同板阵列和不同板混拼，可选择整版或其中一块子板
- PCB 钢网模式缺少有效板框时，按焊盘范围估算边界并明确标记，导出前需确认

### 钢网夹具模式
- 四部分装配：PCB 托盘在最下方；B 面底座、金属钢网、A 面顶盖自下而上叠放，底座与顶盖夹紧钢网后通过托盘上的四根一体定位柱定位
- 螺丝仅布置在 A/B 框周圈并按间距补位；四角是定位柱，不是螺丝。周圈螺丝支持 M2.5/M3/M3.5/M4/M5 等规格联动
- 夹具尺寸按钢网尺寸自动计算 (5mm 步进)，同尺寸 PCB 可复用底座与顶盖
- 异形 PCB 板框完整还原，卡槽间隙可调
- 双面刷锡：选择待刷面，按朝下侧焊盘推算并自动追加避空区（余量可调、可撤销、不覆盖手工），也可绘制矩形、圆形或多边形；生成后核对实体元件外形，可单独或批量指定深度与贯穿，同方式与深度的选区可合成一个外包大矩形，中间一并避空，托盘保留裸板支撑、按需增厚
- 偏心钢网：正反面或多块小板并排开在同一张钢网上时，把钢网放在白纸上拍照，Mason 将 Gerber 锡膏开孔与照片匹配，找出每一块板的位置；托盘中的 PCB 槽随之平移、旋转，钢网与上下框保持居中。也可以手动填写偏移和旋转。

### PCB 钢网模式
- 一体式钢网：PCB 外扩边框 + 顶面卡槽 (深度 = PCB 厚度) + 槽底薄钢网层
- 焊盘开孔仅贯穿钢网层，与板框坐标精确对齐
- 焊盘方形化 (obround → 直角矩形，匹配钢网厂工艺)
- 测试点过滤（默认开启）：优先读取 Gerber X2 测试点 / 元件引脚属性，结合制板包中可选的 `FlyingProbeTesting.json` 元件与引脚信息辅助识别；无用途信息时综合正圆、尺寸与边缘孤立距离识别，保护密集圆孔与等间距孔列，方形、圆角矩形及未知类型不按形状过滤；无用途属性时仍需核对预览
- 二维开孔核对：原始焊盘 / 实际开孔 / 叠加对比，查看自动过滤结果与依据
- 手动开孔：仅在「原始焊盘」中编辑，左键点选或框选后批量开孔 / 封孔 / 恢复自动；右键拖动、滚轮缩放。支持撤销重做，整版与子板同步
- 开孔缩放：在左侧设置默认开孔比例（50–100%）。在二维核对中可在画布上选焊盘，也可用右侧「校对工具」中的「按尺寸选择」，按原始焊盘的短边或面积批量选择。选中后拖动滑块（50–200%）实时预览轮廓，点击「应用」后生效。选 100% 保持原尺寸；点「恢复默认」则重新跟随左侧的默认比例。可在叠加对比中查看新增重叠。
- 密脚错排、大孔开网格等后处理选项
- 外框形状可在「跟随板形」与「矩形」间切换，外框圆角可调
- 梯形取放缺口，便于从卡槽中取出 PCB

### 通用
- 实时 3D 预览 (three.js)，多部件后台预热，切换秒级响应
- 钢网渲染采用快速 STL 路径与缓存，减少首次加载和重复调参的等待时间
- 多配置预设：默认配置和自定义配置都可「另存为新预设」，支持保存修改、重命名与删除；切换前可保存、另存或放弃改动，重启恢复上次选中的已保存预设。仅保存打印与结构参数，不包含板子尺寸、厚度和 Gerber 数据
- 参数撤销 / 重做：支持按钮与快捷键，连续调参合并记录，联动参数一起恢复
- 整体装配预览：支持爆炸视图、PCB / 钢网显隐，查看定位柱及周圈螺丝、螺母的装配关系
- 装配辅助：查看凸台与唇宽的平面夹持区域，实时估算周圈螺丝与螺母的规格、长度及数量
- 导出前核对金属钢网的实际外缘尺寸；当前工作未导出时，退出前提醒确认
- 首次启动简明引导，导入后提示核对钢网尺寸；主题支持跟随系统
- 简体中文 / English / 日本語 / 한국어 四种界面语言，支持手动选择或跟随系统；未支持的系统语言回退到英语
- STL / STEP 双格式导出，可自定义导出文件夹名称，同名自动加序号；全部部件成功后生成最终文件夹，失败时清理本次暂存文件

---

## 🛠️ 快速开始

### 环境要求

| 工具 | 版本 | 说明 |
| --- | --- | --- |
| Node.js | 20+ | 前端构建 |
| Rust | 1.77+ | Tauri 后端编译 |
| Python | 3.11+ | CAD 几何生成 (开发模式) |

### 开发模式运行

```bash
# 1. 安装 Python 依赖
pip install -r python/requirements.txt

# 2. 安装前端依赖并启动
npm install
npm run tauri:dev
```

开发模式下应用会自动探测系统 Python (PATH / 常见安装位置)；若未检测到或缺少依赖，可在「Python 环境」卡片中手动指定路径或一键安装。

### 打包发布 (内置 Python 引擎，用户零配置)

发布包内嵌完整的 Python + build123d/shapely/numpy 运行时，最终用户无需安装任何环境：

```bash
# 1. 构建内置 Python 运行时 (~500MB)
npm run build:python-env

# 2. 打包桌面应用
npm run tauri:build
```

安装包产物位于 `src-tauri/target/release/bundle/` (Windows: `.msi` / `.exe`)。

> **注意**：`resources` 必须使用数组语法 `["resources/python-env"]`，map 语法会摊平 `site-packages` 目录树导致依赖丢失。

---

## 📖 使用流程

### 钢网夹具模式

1. 拖入 Gerber ZIP，自动识别板框轮廓；拼版文件可选择整版或子板
2. 确认 PCB 尺寸 / 厚度，并填写金属钢网的实际外缘长宽
3. (可选) 调整螺丝间距、托盘厚度、卡槽间隙等高级参数
4. 在右侧 3D 预览中分别查看 PCB 托盘 (insert)、B 面底座 (base) 和 A 面顶盖 (cover)
5. 点击「导出」，选择保存位置并确认导出名称，在对应的子文件夹中写入 STL / STEP 文件

### PCB 钢网模式

1. 切换到「PCB 钢网」模式
2. 拖入 Gerber ZIP (需包含 `.GTP` / `.GBP` 锡膏层)
3. 选择钢网层厚度预设 (树脂 0.15mm / 标准 0.2mm / FDM 0.3mm)
4. (可选) 调整默认开孔比例、边框宽、外框圆角、取放缺口等参数
5. 在二维核对中确认开孔位置与自动过滤结果，必要时手动修改，再查看三维模型
6. 导出 STL 用于切片打印，或导出 STEP 继续在 CAD 中编辑

---

## 🏗️ 技术架构

Mason 采用 **Tauri 2 (Rust) + Vue 3 + Python (build123d)** 的混合架构：

```
┌────────────────────┐   IPC    ┌─────────────┐   spawn   ┌──────────────────┐
│  Vue 3 前端        │ ───────▶ │  Rust 后端   │ ────────▶ │ Python CAD 引擎  │
│  three.js 3D 预览  │          │  参数 JSON   │           │ build123d+Shapely│
│  Pinia 参数状态    │ ◀─────── │  STL bytes   │ ◀──────── │ jig_generator.py │
└────────────────────┘          └─────────────┘           └──────────────────┘
```

- 前端将参数通过 Tauri IPC 发送给 Rust，由 Rust 调度 `python/jig_generator.py` 生成模型
- Python 以常驻进程方式运行 (stdin/stdout 行 JSON 协议)，避免重复启动开销
- STL 按参数哈希缓存在前端，切换部件不重复计算；应用启动时后台预热各部件
- 千级焊盘钢网采用快速 STL 路径 (numpy 直接生成三角面 + OCC 平面网格化)，渲染性能提升至秒级

### 关键文件

| 路径 | 说明 |
| --- | --- |
| `python/jig_generator.py` | CAD 几何生成：`build_base` / `build_insert` / `build_cover` / `build_stencil` |
| `src/lib/gerber/parser.ts` | RS-274X 板框解析器 |
| `src/lib/gerber/pads.ts` | 锡膏层焊盘几何提取 |
| `src/stores/config.ts` | Pinia 全局配置状态 |
| `src/components/ModelPreview.vue` | three.js 3D 预览与 STL 缓存 |
| `src/components/StencilForm.vue` | 钢网模式参数面板 |
| `src/components/ConfigForm.vue` | 夹具模式参数面板 |
| `src-tauri/src/commands.rs` | Tauri IPC 命令 |
| `src-tauri/src/scad.rs` | Python 常驻进程管理 |

---

## 🧪 测试

项目包含前端单元测试与 Python 几何验证测试：

```bash
# 前端：Gerber 解析器单元测试
npm test

# 前端类型检查
npx vue-tsc --noEmit

# Rust 编译检查
cd src-tauri && cargo check

# Python 几何端到端验证 (build123d)
python python/tests/run_all.py

python -m pip install pytest
python -m pytest python/test_jig_generator.py -q
```

几何验证覆盖螺丝布局、三部件几何与孔位、异形板框、钢网开孔、取放缺口、B 面螺母孔和元件避空。另有 pytest 几何回归测试，覆盖单独开孔缩放等行为。

CI 通过 GitHub Actions 串联以上全部检查，每次 push / PR 自动运行。

---

## 📁 项目结构

```
mason/
├── .github/workflows/ci.yml          # CI: vitest + vue-tsc + cargo check + python tests
├── public/                           # 静态资源 (logo.svg)
├── scripts/build-python-env.ps1      # 内嵌 Python 运行时构建脚本
├── src/                              # Vue 3 前端
│   ├── components/                   # 业务组件 (ConfigForm / StencilForm / ModelPreview ...)
│   ├── composables/                  # useGerberOutline / useGerberStencil
│   ├── lib/gerber/                   # 自研 Gerber 解析器 + 单元测试
│   ├── i18n/                         # 中 / 英 / 日 / 韩文案
│   └── stores/                       # Pinia 状态管理
├── src-tauri/                        # Rust 后端 (Tauri)
│   └── src/{commands,scad,python_detect,generation,error}.rs
├── python/
│   ├── jig_generator.py              # build123d CAD 生成 (base/insert/cover/stencil)
│   └── tests/                        # 几何端到端测试
├── test_gerber/                      # 示例 Gerber 文件
└── README.md
```

---

## ❓ 常见问题

**Q: 启动后显示「未检测到 Python」？**
A: 开发模式下应用会探测 PATH 和标准安装位置。若 Python 装在自定义路径，在「Python 环境」卡片手动指定 `python.exe`，需已安装 `build123d`、`shapely`、`numpy`。发布版自带内置引擎，无需此步骤。

**Q: Gerber ZIP 解析失败？**
A: 板框识别依赖 `.GKO` / `*Edge.Cuts*` / `.GM1` 文件；PCB 钢网模式需要 `.GTP` 或 `.GBP` 的锡膏层。该模式缺少有效板框时会按焊盘范围估算边界，导出前需核对确认。若解析失败，请检查 ZIP 中实际包含的层文件及其扩展名。

**Q: 钢网焊盘和 PCB 焊盘对不上？**
A: Mason 默认对长圆形焊盘做方形化处理 (匹配钢网厂工艺)，并按 PCB 板框居中对齐。若仍有偏差，检查 Gerber 坐标系是否与板框层一致。

**Q: 导出的文件在哪里？**
A: 导出时会在所选目录创建以导出名称命名的子文件夹，默认使用导入文件名，也可以自行修改。所有生成的 STL / STEP 文件放入其中；同名时自动追加序号，保留已有文件。

---

## 📄 许可证

[MIT](./LICENSE)

---

## 🙏 致谢

- [build123d](https://github.com/gumyr/build123d) — Python 参数化 CAD 内核
- [Tauri](https://tauri.app/) — 桌面应用框架
- [Vue 3](https://vuejs.org/) / [Pinia](https://pinia.vuejs.org/) / [Element Plus](https://element-plus.org/) / [three.js](https://threejs.org/)
- [Shapely](https://github.com/shapely/shapely) — 2D 几何运算

---

<div align="center">

如果觉得项目对您有帮助，请给个 ⭐ Star 支持一下！这对我非常重要 🙏

[![Star History Chart](https://img.shields.io/github/stars/NingZiXi/mason?style=social)](https://github.com/NingZiXi/mason/stargazers)

</div>
