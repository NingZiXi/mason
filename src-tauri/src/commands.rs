//! Tauri IPC 命令入口
use crate::error::AppError;
use crate::python_detect;
use crate::scad;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::AppHandle;
use tauri_plugin_store::StoreExt;

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum JigPrintSide {
    #[default]
    Top,
    Bottom,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComponentReliefShape {
    Rect,
    Circle,
    Polygon,
}

/// A component pocket in canonical imported top-view PCB coordinates (mm).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComponentReliefRegion {
    pub id: String,
    pub shape: ComponentReliefShape,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    /// Absolute top-view vertices for polygon pockets; omitted for legacy shapes.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub points: Vec<[f64; 2]>,
    /// A per-pocket depth; older plans fall back to component_relief_depth.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depth: Option<f64>,
    /// Open the entire tray; depth remains stored for returning to blind mode.
    #[serde(default, skip_serializing_if = "is_false")]
    pub through: bool,
    /// Allow a blind pocket to extend through the PCB locating edge.
    #[serde(default, skip_serializing_if = "is_false")]
    pub overhang: bool,
}

fn is_false(value: &bool) -> bool { !value }
fn is_zero(value: &f64) -> bool { *value == 0.0 }

/// Jig-mode board position on an off-centre or multi-board stencil (mm, quarter turns).
/// The printing-view board is turned `quarter` × 90° counter-clockwise, then moved
/// by (x, y) from the stencil centre.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PcbPlacement {
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub quarter: u8,
    /// Whether this placement uses the photographed sheet face down.
    #[serde(default, skip_serializing_if = "is_false")]
    pub stencil_flipped: bool,
}

/// 与前端 TS 类型保持一致的参数结构(v2 结构:参考商用钢网夹)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScadParams {
    pub pcb_size_x: f64,
    pub pcb_size_y: f64,
    pub pcb_thickness: f64,
    pub pcb_pocket_clearance: f64,
    /// PCB 板框多边形点 [[x, y], ...],已居中(以 bbox 中心为原点)
    /// 空数组 = 用矩形代替(向后兼容)
    #[serde(default)]
    pub pcb_outline_points: Vec<[f64; 2]>,
    /// PCB 板框内孔轮廓 [[[x, y], ...], ...],同 pcb_outline_points 坐标系
    /// 空数组 = 无内孔
    #[serde(default)]
    pub pcb_outline_holes: Vec<Vec<[f64; 2]>>,
    /// Optional underside components. The engine preserves the PCB support datum.
    #[serde(default)]
    pub component_relief_enabled: bool,
    #[serde(default = "default_component_relief_depth")]
    pub component_relief_depth: f64,
    #[serde(default)]
    pub jig_print_side: JigPrintSide,
    #[serde(default)]
    pub component_relief_regions: Vec<ComponentReliefRegion>,
    /// The other pocket's relief plan, kept in canonical PCB coordinates.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub component_relief_regions_peer: Vec<ComponentReliefRegion>,
    /// Both board placements are built into one physical tray.
    #[serde(default, skip_serializing_if = "is_false")]
    pub shared_stencil_tray: bool,
    /// Same physical pocket accepts a centred/flipped PCB for separate sheets.
    #[serde(default, skip_serializing_if = "is_false")]
    pub reversible_jig_tray: bool,
    /// Board position on the stencil; omitted keeps the board centred.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pcb_placement: Option<PcbPlacement>,
    /// The other printing side's slot, cut into the tray in shared-tray mode.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pcb_placement_peer: Option<PcbPlacement>,
    /// 钢网外缘长/宽(mm,可为矩形)—— 独立模式。
    /// 0 = 非独立模式(钢网外框由板框+边框宽推导)
    #[serde(default)]
    pub stencil_size_x: f64,
    #[serde(default)]
    pub stencil_size_y: f64,
    /// 单值钢网尺寸(正方形)，供建模引擎的旧式参数输入使用
    #[serde(default)]
    pub stencil_size: f64,
    /// 周圈螺丝间距(B 面配置;0 = 关闭周圈孔)
    pub screw_spacing: f64,
    /// 螺丝规格,用于联动周圈孔径和六角螺母尺寸
    #[serde(default = "default_screw_spec")]
    pub screw_spec: String,
    pub base_height: f64,
    pub top_cover_height: f64,
    pub jig_size: f64,
    #[serde(default = "default_insert_height")]
    pub insert_height: f64,
    // --- v2 结构参数(缺省时使用建模默认值) ---
    /// 凸台高度(其余为底板)
    #[serde(default = "default_platter_height")]
    pub platter_height: f64,
    /// 凸台阶宽(槽到凸台外缘)—— 派生回显字段
    #[serde(default = "default_platter_margin")]
    pub platter_margin: f64,
    /// 钢网外缘压在凸台上的唇宽(mm) —— 单条滑块,四边一致;
    /// 凸台半宽逐轴 = max(stencil_half - lip, slot_half)
    #[serde(default = "default_stencil_lip")]
    pub stencil_lip: f64,
    /// A/B 框窗口相对凸台的单边间隙
    #[serde(default = "default_window_gap")]
    pub window_gap: f64,
    /// 矩形板凸台圆角半径
    #[serde(default = "default_platter_corner_radius")]
    pub platter_corner_radius: f64,
    /// Legacy bottom eject-hole switch: 0 = off, any positive value = on.
    #[serde(default = "default_eject_slot_width")]
    pub eject_slot_width: f64,
    /// Bottom eject-hole diameter in mm; 0 preserves legacy automatic sizing.
    #[serde(default)]
    pub eject_hole_diameter: f64,
    /// 取放缺口位置:up / down / left / right 任意组合(空 = 关闭)
    #[serde(default = "default_pry_notch_sides")]
    pub pry_notch_sides: Vec<String>,
    /// 取放缺口大小比例(0.5~1.5,默认 1.0)
    #[serde(default = "default_pry_notch_scale")]
    pub pry_notch_scale: f64,
    /// Legacy field used to derive the four alignment-post diameter (stored value + 4 mm).
    #[serde(default = "default_corner_screw_d")]
    pub corner_screw_d: f64,
    /// 4 角定位柱与 A/B 面孔之间的径向间隙(mm,默认 0.225)
    #[serde(default = "default_post_clearance")]
    pub post_clearance: f64,
    /// 周圈螺丝直径(M3.5)
    #[serde(default = "default_peri_screw_d")]
    pub peri_screw_d: f64,
    /// 是否在 B 面生成六角螺母沉孔
    #[serde(default = "default_use_hex_nut")]
    pub use_hex_nut: bool,
    /// 六角螺母对边距(mm)
    #[serde(default = "default_nut_across_flats")]
    pub nut_across_flats: f64,
    /// 六角螺母高度(mm)
    #[serde(default = "default_nut_height")]
    pub nut_height: f64,
    /// 六角螺母槽单侧装配间隙(mm),独立于螺母标称尺寸。
    #[serde(default = "default_nut_pocket_clearance")]
    pub nut_pocket_clearance: f64,
    /// 外缘圆角半径
    #[serde(default = "default_outer_corner_radius")]
    pub outer_corner_radius: f64,
    // --- PCB 钢网(一体式)参数 ---
    /// 槽底钢网层厚度(mm,默认 0.3 / FDM)
    #[serde(default = "default_stencil_thickness")]
    pub stencil_thickness: f64,
    /// 焊盘开孔缩小百分比(0~50,默认 10)
    #[serde(default = "default_pad_shrink")]
    pub pad_shrink: f64,
    /// Optional measured laser kerf width (mm); applied only by DXF aperture inspection.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub dxf_kerf_compensation_mm: f64,
    /// Disable 3D board-pocket and frame clipping when preparing laser-cut apertures.
    #[serde(default, skip_serializing_if = "is_false")]
    pub laser_cutting: bool,
    /// 钢网边框宽(PCB 到外框边缘,mm,默认 8)
    #[serde(default = "default_stencil_frame_width")]
    pub stencil_frame_width: f64,
    /// 钢网外框圆角半径(mm,默认 3)
    #[serde(default = "default_stencil_corner_radius")]
    pub stencil_corner_radius: f64,
    /// 钢网外框形状:outline=跟随板形(默认)/ rect=矩形
    #[serde(default = "default_stencil_frame_shape")]
    pub stencil_frame_shape: String,
    /// Build a plain sheet instead of a framed stencil with a PCB pocket.
    #[serde(default, skip_serializing_if = "is_false")]
    pub stencil_flat_sheet: bool,
    /// Length and width of the plain sheet (mm).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub stencil_sheet_x: f64,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub stencil_sheet_y: f64,
    /// PCB 卡槽间隙(PCB 到卡槽壁单边,mm,默认 0.2)
    #[serde(default = "default_pocket_clearance")]
    pub pocket_clearance: f64,
    /// 喇叭孔:刮刀面开孔放大百分比(100=关闭,默认 105)
    #[serde(default = "default_stencil_taper")]
    pub stencil_taper: f64,
    /// 密脚错排开关(默认开)
    #[serde(default = "default_stencil_stagger")]
    pub stencil_stagger: bool,
    /// 密脚判定阈值:焊盘中心间距小于该值(mm)
    #[serde(default = "default_stencil_stagger_gap")]
    pub stencil_stagger_gap: f64,
    /// 密脚错排偏移量(mm)
    #[serde(default = "default_stencil_stagger_offset")]
    pub stencil_stagger_offset: f64,
    /// 测试点过滤开关(默认开启,结合用途属性及几何特征)
    #[serde(default = "default_stencil_filter_test_points")]
    pub stencil_filter_test_points: bool,
    /// 测试点最大直径(mm)
    #[serde(default = "default_stencil_test_point_max_dia")]
    pub stencil_test_point_max_dia: f64,
    /// 测试点孤立距离(mm)
    #[serde(default = "default_stencil_test_point_isolation")]
    pub stencil_test_point_isolation: f64,
    /// 大孔开网格开关(默认关)
    #[serde(default = "default_stencil_grid")]
    pub stencil_grid: bool,
    /// 网格阈值:单边大于该值(mm)的开孔加网格
    #[serde(default = "default_stencil_grid_size")]
    pub stencil_grid_size: f64,
    /// 网格条宽(mm)
    #[serde(default = "default_stencil_grid_bar")]
    pub stencil_grid_bar: f64,
    /// 焊盘列表(旧格式:顶点数组;新格式:多部件 {parts:[{polarity,points,holes}],polarity})
    #[serde(default)]
    pub stencil_pads: serde_json::Value,
    /// 顶层(Top Paste)焊盘列表(与板框同居中坐标系)
    #[serde(default)]
    pub stencil_pads_top: serde_json::Value,
    /// 底层(Bottom Paste)焊盘列表(Python 侧生成时做 Y 镜像)
    #[serde(default)]
    pub stencil_pads_bottom: serde_json::Value,
}

fn default_insert_height() -> f64 { 8.0 }
fn default_component_relief_depth() -> f64 { 3.0 }
fn default_screw_spec() -> String { "M3".to_string() }
fn default_platter_height() -> f64 { 4.0 }
fn default_platter_margin() -> f64 { 5.0 }
fn default_stencil_lip() -> f64 { 15.0 }
fn default_window_gap() -> f64 { 0.5 }
fn default_platter_corner_radius() -> f64 { 4.5 }
fn default_eject_slot_width() -> f64 { 22.0 }
fn default_pry_notch_sides() -> Vec<String> { vec!["down".to_string()] }
fn default_pry_notch_scale() -> f64 { 1.0 }
fn default_corner_screw_d() -> f64 { 5.0 }
fn default_post_clearance() -> f64 { 0.225 }
fn default_peri_screw_d() -> f64 { 3.5 }
fn default_use_hex_nut() -> bool { true }
fn default_nut_across_flats() -> f64 { 5.5 }
fn default_nut_height() -> f64 { 2.7 }
fn default_nut_pocket_clearance() -> f64 { 0.2 }
fn default_outer_corner_radius() -> f64 { 5.0 }
fn default_stencil_thickness() -> f64 { 0.3 }
fn default_pad_shrink() -> f64 { 0.0 }
fn default_stencil_frame_width() -> f64 { 12.0 }
fn default_stencil_corner_radius() -> f64 { 3.0 }
fn default_stencil_frame_shape() -> String { "outline".to_string() }
fn default_pocket_clearance() -> f64 { 0.3 }
fn default_stencil_taper() -> f64 { 105.0 }
fn default_stencil_stagger() -> bool { false }
fn default_stencil_stagger_gap() -> f64 { 0.55 }
fn default_stencil_stagger_offset() -> f64 { 0.15 }
fn default_stencil_filter_test_points() -> bool { true }
fn default_stencil_test_point_max_dia() -> f64 { 1.9 }
fn default_stencil_test_point_isolation() -> f64 { 1.5 }
fn default_stencil_grid() -> bool { false }
fn default_stencil_grid_size() -> f64 { 2.0 }
fn default_stencil_grid_bar() -> f64 { 0.5 }

/// 部件标识
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Part {
    Base,
    PcbInsert,
    TopCover,
    StencilTop,
    StencilBottom,
}

impl Part {
    pub fn to_str(&self) -> &'static str {
        match self {
            Part::Base => "base",
            Part::PcbInsert => "insert",
            Part::TopCover => "cover",
            Part::StencilTop => "stencil_top",
            Part::StencilBottom => "stencil_bottom",
        }
    }
}

const STORE_FILE: &str = "settings.json";
const KEY_PYTHON_PATH: &str = "python_path";
const MAX_DROPPED_FILE_BYTES: u64 = 256 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 引擎状态与一键配置
// ---------------------------------------------------------------------------

/// 引擎(Python + CAD 依赖)状态
#[derive(Debug, Clone, Serialize)]
pub struct EngineStatus {
    /// 找到的 python.exe 路径(None = 未找到)
    pub python_path: Option<String>,
    /// CAD 依赖(build123d/shapely/numpy)是否齐全
    pub deps_ok: bool,
    /// 缺失的依赖名列表
    pub missing: Vec<String>,
    /// 是否使用随应用打包的内置引擎
    pub bundled: bool,
    pub probe_error: Option<String>,
}

// Only diagnose missing packages after a real worker fails to start. A package
// spec can exist even when its native DLLs/shared libraries cannot load.
async fn probe_deps(cmd: std::process::Command) -> Result<Vec<String>, String> {
    let script = "import importlib.util,json; print(json.dumps([m for m in ('build123d','shapely','numpy') if importlib.util.find_spec(m) is None]))";
    let mut cmd = tokio::process::Command::from(cmd);
    cmd.kill_on_drop(true).args(["-c", script]);
    let output = tokio::time::timeout(std::time::Duration::from_secs(10), cmd.output()).await
        .map_err(|_| "Python dependency check timed out".to_string())?.map_err(|err| err.to_string())?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let tail: Vec<_> = stderr.trim().chars().rev().take(1200).collect();
        return Err(format!("{}: {}", output.status, tail.into_iter().rev().collect::<String>()));
    }
    serde_json::from_slice(&output.stdout).map_err(|err| err.to_string())
}

#[cfg(test)]
mod probe_tests {
    use super::*;

    #[tokio::test]
    async fn failed_interpreter_is_not_reported_as_three_missing_packages() {
        let python = python_detect::find_python_in_path().expect("Python on test host");
        let mut failed = python_detect::python_command(&python);
        failed.args(["-c", "import sys; sys.exit('startup failed')"]);
        assert!(probe_deps(failed).await.unwrap_err().contains("startup failed"));
        // A working interpreter with site-packages disabled really is missing all three.
        let mut empty = python_detect::python_command(&python);
        empty.args(["-I", "-S"]);
        assert_eq!(probe_deps(empty).await.unwrap(), ["build123d", "shapely", "numpy"]);
    }
}

/// 查询引擎状态:用户配置 > 内置引擎 > 系统搜索;找到 python 后检查依赖
#[tauri::command]
pub async fn get_engine_status(app: AppHandle) -> Result<EngineStatus, AppError> {
    let configured = app
        .store(STORE_FILE)
        .ok()
        .and_then(|s| s.get(KEY_PYTHON_PATH))
        .and_then(|v| v.as_str().map(String::from))
        .filter(|s| !s.is_empty() && std::path::Path::new(s).exists());

    let bundled = scad::bundled_python(Some(&app));

    // 优先级与生成路径一致:用户配置 > 内置 > 系统
    let python = configured
        .clone()
        .or_else(|| bundled.clone())
        .or_else(python_detect::detect_python);
    let using_bundled = python == bundled && bundled.is_some();

    match python {
        Some(p) => {
            let (missing, probe_error) = match scad::verify_preview_engine(&app, &p).await {
                Ok(()) => (Vec::new(), None),
                Err(err) => match probe_deps(python_detect::python_command(&p)).await {
                    Ok(missing) if !missing.is_empty() => (missing, None),
                    _ => (Vec::new(), Some(err.to_string())),
                },
            };
            Ok(EngineStatus {
                python_path: Some(p),
                deps_ok: probe_error.is_none() && missing.is_empty(),
                probe_error,
                missing,
                bundled: using_bundled,
            })
        }
        None => Ok(EngineStatus {
            python_path: None,
            deps_ok: false,
            missing: Vec::new(),
            bundled: false,
            probe_error: None,
        }),
    }
}

/// Installers may print the system code page. `lines()` stops at the first
/// invalid byte, which closes the pipe and can fail an otherwise good install.
fn for_each_line(output: impl std::io::Read, mut emit: impl FnMut(String)) {
    use std::io::BufRead;
    let mut reader = std::io::BufReader::new(output);
    let mut line = Vec::new();
    while reader.read_until(b'\n', &mut line).is_ok_and(|read| read > 0) {
        emit(String::from_utf8_lossy(line.trim_ascii_end()).into_owned());
        line.clear();
    }
}

#[cfg(test)]
#[test]
fn installer_output_continues_after_invalid_utf8() {
    let mut lines = Vec::new();
    for_each_line(&b"first\r\n\xc4\xe3\nlast"[..], |line| lines.push(line));
    assert_eq!(lines.len(), 3);
    assert_eq!((lines[0].as_str(), lines[2].as_str()), ("first", "last"));
}

/// 逐行读取子进程输出并 emit 到前端;返回是否退出成功
async fn run_with_log(app: &AppHandle, mut cmd: std::process::Command) -> Result<(), AppError> {
    use std::process::Stdio;
    use tauri::Emitter;

    // Windows: 隐藏控制台黑窗口
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| AppError::Io(format!("启动安装进程失败: {}", e)))?;

    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();

    let h_stdout = app.clone();
    let t_out = tokio::task::spawn_blocking(move || {
        for_each_line(stdout, |line| { let _ = h_stdout.emit("install-log", line); });
    });
    let h_err = app.clone();
    let t_err = tokio::task::spawn_blocking(move || {
        for_each_line(stderr, |line| { let _ = h_err.emit("install-log", line); });
    });

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(600);
    let status = loop {
        match child
            .try_wait()
            .map_err(|e| AppError::Io(format!("等待安装进程失败: {}", e)))?
        {
            Some(status) => break status,
            None if tokio::time::Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = app.emit("install-log", "[timeout] 安装超时(10 分钟),请检查网络后重试");
                return Err(AppError::Timeout("安装超时(10 分钟)".into()));
            }
            None => tokio::time::sleep(std::time::Duration::from_millis(200)).await,
        }
    };

    let _ = t_out.await;
    let _ = t_err.await;

    if status.success() {
        Ok(())
    } else {
        Err(AppError::RenderFailed(format!(
            "安装进程退出码 {:?},详见日志输出",
            status.code()
        )))
    }
}

/// 一键安装 CAD 依赖(pip,走清华镜像;--progress-bar off 输出干净的行流)
#[tauri::command]
pub async fn install_deps(
    app: AppHandle,
    python_path: String,
) -> Result<(), AppError> {
    use tauri::Emitter;
    if !std::path::Path::new(&python_path).exists() {
        return Err(AppError::Other(format!("路径不存在: {}", python_path)));
    }
    // Installed resources are part of the signed application. Repairing the
    // packaged engine in place would invalidate that signature.
    #[cfg(not(debug_assertions))]
    if let Some(bundled) = scad::bundled_python(Some(&app)) {
        let selected = std::fs::canonicalize(&python_path)?;
        if std::fs::canonicalize(bundled).is_ok_and(|path| path == selected) {
            return Err(AppError::Other(
                "内置引擎不能原地安装依赖。请重新安装 Mason，或选择外部 Python 后安装依赖。".into(),
            ));
        }
    }
    let _ = app.emit("install-log", "> pip install build123d==0.12.0 cadquery-ocp-novtk==7.9.3.1.1 shapely numpy(清华镜像)");

    let mut cmd = python_detect::python_command(&python_path);
    cmd.arg("-m")
        .arg("pip")
        .arg("install")
        .arg("--no-input")
        .arg("--progress-bar")
        .arg("off")
        .arg("-i")
        .arg("https://pypi.tuna.tsinghua.edu.cn/simple")
        .arg("build123d==0.12.0")
        .arg("cadquery-ocp-novtk==7.9.3.1.1")
        .arg("shapely")
        .arg("numpy");

    run_with_log(&app, cmd).await
}

/// 一键安装 Python(winget 静默安装 3.12);成功后返回新装的 python 路径
#[cfg(target_os = "windows")]
#[tauri::command]
pub async fn install_python(app: AppHandle) -> Result<String, AppError> {
    use tauri::Emitter;
    let _ = app.emit("install-log", "> winget install Python.Python.3.12(静默安装)");

    let mut cmd = std::process::Command::new("winget");
    cmd.arg("install")
        .arg("--id").arg("Python.Python.3.12")
        .arg("-e")
        .arg("--silent")
        .arg("--disable-interactivity")
        .arg("--accept-source-agreements")
        .arg("--accept-package-agreements");

    run_with_log(&app, cmd).await?;

    // winget 装完 PATH 不一定对当前进程刷新:直接扫安装目录
    tokio::time::sleep(std::time::Duration::from_secs(2)).await; // 等文件落盘
    let found = python_detect::find_python_in_localappdata()
        .or_else(python_detect::find_python_in_path)
        .ok_or_else(|| {
            AppError::Other(
                "winget 安装完成但未找到 python.exe,请手动选择安装位置".into(),
            )
        })?;
    Ok(found)
}

/// 非 Windows 平台不支持一键安装 Python(发布版自带内置引擎)
#[cfg(not(target_os = "windows"))]
#[tauri::command]
pub async fn install_python(_app: AppHandle) -> Result<String, AppError> {
    Err(AppError::Other(
        "一键安装 Python 仅支持 Windows;非 Windows 平台请使用内置引擎或手动安装".into(),
    ))
}

/// 用户手动设置 Python 路径,持久化到 store
/// 自动把 Git Bash 风格路径(/c/...)转成 Windows 原生路径
#[tauri::command]
pub async fn set_python_path(app: AppHandle, path: String) -> Result<String, AppError> {
    use crate::python_detect;

    // 路径归化(Git Bash → Windows)
    let normalized = python_detect::normalize_path(&path);

    // 验证文件存在(尝试多个变体)
    let candidates = [
        normalized.clone(),
        path.clone(),
        // 也试试加 .exe 后缀
        format!("{}.exe", normalized.trim_end_matches(".exe")),
    ];
    let actual = candidates
        .iter()
        .find(|p| !p.is_empty() && std::path::Path::new(p).exists())
        .ok_or_else(|| AppError::Other(format!("路径不存在: {}", path)))?
        .clone();

    let store = app
        .store(STORE_FILE)
        .map_err(|e| AppError::Other(format!("打开设置文件失败: {}", e)))?;

    store.set(KEY_PYTHON_PATH, serde_json::Value::String(actual.clone()));
    store
        .save()
        .map_err(|e| AppError::Other(format!("保存设置失败: {}", e)))?;

    Ok(actual)
}

/// 渲染单个部件为 STL,返回字节数组(供前端预览)
#[tauri::command]
pub async fn generate_stl(
    app: AppHandle,
    params: ScadParams,
    part: Part,
    request_id: Option<String>,
    background: Option<bool>,
) -> Result<tauri::ipc::Response, AppError> {
    let configured = app
        .store(STORE_FILE)
        .ok()
        .and_then(|s| s.get(KEY_PYTHON_PATH))
        .and_then(|v| v.as_str().map(String::from))
        .filter(|s| !s.is_empty());

    // 返回原始字节(Response 走二进制通道):Vec<u8> 走 JSON 数字数组会把
    // 数 MB 的 STL 膨胀成几十 MB 文本,序列化/传输/解析全部变慢
    let bytes = scad::render_to_stl(&app, configured.as_deref(), &params, part, request_id, background.unwrap_or(false)).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub fn cancel_generation(request_ids: Vec<String>, interrupt: bool) {
    crate::generation::preview().cancel(&request_ids, interrupt);
}

/// 单个部件体积(mm³)/表面积(mm²),供前端"打印信息卡"估算耗材克重
#[derive(Debug, Clone, Serialize)]
pub struct PartMetrics {
    pub volume_mm3: f64,
    pub area_mm2: f64,
}

#[tauri::command]
pub async fn part_metrics(
    app: AppHandle,
    params: ScadParams,
    part: Part,
    request_id: Option<String>,
) -> Result<PartMetrics, AppError> {
    let configured = app
        .store(STORE_FILE)
        .ok()
        .and_then(|s| s.get(KEY_PYTHON_PATH))
        .and_then(|v| v.as_str().map(String::from))
        .filter(|s| !s.is_empty());

    let (volume_mm3, area_mm2) =
        scad::part_metrics(&app, configured.as_deref(), &params, part, request_id).await?;
    Ok(PartMetrics { volume_mm3, area_mm2 })
}

/// 使用与模型相同的焊盘处理流程返回二维核对数据。
#[tauri::command]
pub async fn inspect_stencil(
    app: AppHandle,
    params: ScadParams,
    part: Part,
    request_id: Option<String>,
) -> Result<serde_json::Value, AppError> {
    if !matches!(part, Part::StencilTop | Part::StencilBottom) {
        return Err(AppError::Other("二维核对仅支持钢网顶层或底层".into()));
    }
    let configured = app.store(STORE_FILE).ok()
        .and_then(|s| s.get(KEY_PYTHON_PATH))
        .and_then(|v| v.as_str().map(String::from))
        .filter(|s| !s.is_empty());
    scad::inspect_stencil(&app, configured.as_deref(), &params, part, request_id).await
}

/// Apply the engine's exact support checks before accepting automatic pockets.
#[tauri::command]
pub async fn validate_component_relief(
    app: AppHandle,
    params: ScadParams,
    request_id: Option<String>,
) -> Result<serde_json::Value, AppError> {
    let configured = app.store(STORE_FILE).ok()
        .and_then(|s| s.get(KEY_PYTHON_PATH))
        .and_then(|v| v.as_str().map(String::from))
        .filter(|s| !s.is_empty());
    scad::validate_component_relief(&app, configured.as_deref(), &params, request_id).await
}

/// Merge same-depth pockets and validate retained support before applying them.
#[tauri::command]
pub async fn merge_component_relief(
    app: AppHandle,
    params: ScadParams,
    gap: f64,
    selected_ids: Option<Vec<String>>,
    request_id: Option<String>,
) -> Result<serde_json::Value, AppError> {
    let configured = app.store(STORE_FILE).ok()
        .and_then(|s| s.get(KEY_PYTHON_PATH))
        .and_then(|v| v.as_str().map(String::from))
        .filter(|s| !s.is_empty());
    scad::merge_component_relief(&app, configured.as_deref(), &params, gap,
        selected_ids.as_deref(), request_id).await
}

fn staged_export_file(token: &str, filename: &str) -> Result<PathBuf, AppError> {
    crate::export_directory::transactions().lock()
        .map_err(|_| AppError::Other("Export transaction lock failed".into()))?
        .staged_file(token, filename).map_err(AppError::from)
}

/// 把单个部件渲染到导出事务的暂存目录
#[tauri::command]
pub async fn export_stl(
    app: AppHandle,
    params: ScadParams,
    part: Part,
    token: String,
    filename: String,
) -> Result<(), AppError> {
    let path = staged_export_file(&token, &filename)?;
    let configured = app
        .store(STORE_FILE)
        .ok()
        .and_then(|s| s.get(KEY_PYTHON_PATH))
        .and_then(|v| v.as_str().map(String::from))
        .filter(|s| !s.is_empty());

    scad::render_to_file(&app, configured.as_deref(), &params, part, &path).await
}

/// 把前端缓存的模型字节写入导出暂存目录,避免重复生成。
/// 走 IPC 二进制请求体:JSON 数字数组会让数 MB 的模型膨胀数倍并阻塞界面
#[tauri::command]
pub async fn write_file_bytes(request: tauri::ipc::Request<'_>) -> Result<(), AppError> {
    let header = |name: &str| request.headers().get(name).and_then(|value| value.to_str().ok())
        .ok_or_else(|| AppError::Other(format!("Missing export header: {name}")));
    let path = staged_export_file(header("x-export-token")?, header("x-export-filename")?)?;
    let bytes = request_bytes(request.body())?;
    std::fs::write(&path, &*bytes)
        .map_err(|e| AppError::Io(format!("写入文件失败 {}: {}", path.display(), e)))
}

/// Tauri's postMessage fallback delivers a binary body as a JSON number array.
fn request_bytes(body: &tauri::ipc::InvokeBody) -> Result<std::borrow::Cow<'_, [u8]>, AppError> {
    match body {
        tauri::ipc::InvokeBody::Raw(bytes) => Ok(bytes.into()),
        tauri::ipc::InvokeBody::Json(value) => Vec::<u8>::deserialize(value).map(Into::into)
            .map_err(|e| AppError::Other(format!("Invalid export data: {e}"))),
    }
}

#[cfg(test)]
#[test]
fn export_bytes_accept_binary_and_fallback_bodies() {
    use tauri::ipc::InvokeBody;
    assert_eq!(&*request_bytes(&InvokeBody::Raw(vec![0, 255])).unwrap(), [0, 255]);
    assert_eq!(&*request_bytes(&InvokeBody::Json(serde_json::json!([0, 255]))).unwrap(), [0, 255]);
    assert!(request_bytes(&InvokeBody::Json(serde_json::json!([256]))).is_err());
}

#[tauri::command]
pub async fn begin_model_export(parent_dir: String, name: String, filenames: Vec<String>) -> Result<crate::export_directory::ExportTransaction, AppError> {
    crate::export_directory::transactions().lock()
        .map_err(|_| AppError::Other("Export transaction lock failed".into()))?
        .begin(std::path::Path::new(&parent_dir), &name, filenames).map_err(AppError::from)
}

#[tauri::command]
pub async fn commit_model_export(token: String) -> Result<String, AppError> {
    tokio::task::spawn_blocking(move || {
        let path = crate::export_directory::transactions().lock()
            .map_err(|_| AppError::Other("Export transaction lock failed".into()))?
            .commit(&token)?;
        Ok(crate::export_directory::display_path(&path))
    }).await.map_err(|error| AppError::Other(format!("Export commit task failed: {error}")))?
}

#[tauri::command]
pub async fn abort_model_export(token: String) -> Result<(), AppError> {
    crate::export_directory::transactions().lock()
        .map_err(|_| AppError::Other("Export transaction lock failed".into()))?
        .abort(&token).map_err(AppError::from)
}

/// 读取拖入的文件,供 drag-drop 后使用
#[tauri::command]
pub async fn read_dropped_file(path: String) -> Result<tauri::ipc::Response, AppError> {
    // Dropped by mistake, a disk image or video would otherwise be loaded whole.
    let metadata = tokio::fs::metadata(&path).await
        .map_err(|e| AppError::Io(format!("读取文件失败 {}: {}", path, e)))?;
    if !metadata.is_file() || metadata.len() > MAX_DROPPED_FILE_BYTES {
        return Err(AppError::Io(format!("无法读取 {}: 不是普通文件或超过 256 MB", path)));
    }
    let bytes = tokio::fs::read(&path).await
        .map_err(|e| AppError::Io(format!("读取文件失败 {}: {}", path, e)))?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(test)]
#[tokio::test]
async fn dropped_zip_reaches_the_webview_as_original_binary_bytes() {
    use tauri::ipc::{InvokeResponseBody, IpcResponse};

    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../docs/assets/examples/mason-pcb2-gerber.zip");
    let original = std::fs::read(&path).unwrap();
    let response = read_dropped_file(path.to_str().unwrap().to_owned()).await.unwrap();
    assert!(matches!(response.body().unwrap(), InvokeResponseBody::Raw(bytes) if bytes == original));
}

#[cfg(test)]
mod parameter_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn dxf_kerf_compensation_defaults_off_and_roundtrips_mm() {
        let mut raw = json!({
            "pcb_size_x": 20, "pcb_size_y": 20, "pcb_thickness": 1.6,
            "pcb_pocket_clearance": 0.2, "screw_spacing": 40,
            "base_height": 4, "top_cover_height": 4, "jig_size": 100
        });
        let defaults: ScadParams = serde_json::from_value(raw.clone()).unwrap();
        assert_eq!(defaults.dxf_kerf_compensation_mm, 0.0);
        raw["dxf_kerf_compensation_mm"] = json!(0.12);
        let params: ScadParams = serde_json::from_value(raw).unwrap();
        assert_eq!(params.dxf_kerf_compensation_mm, 0.12);
        assert_eq!(serde_json::to_value(params).unwrap()["dxf_kerf_compensation_mm"], json!(0.12));
    }

    #[test]
    fn laser_cutting_mode_defaults_off_and_roundtrips() {
        let mut raw = json!({
            "pcb_size_x": 20, "pcb_size_y": 20, "pcb_thickness": 1.6,
            "pcb_pocket_clearance": 0.2, "screw_spacing": 40,
            "base_height": 4, "top_cover_height": 4, "jig_size": 100
        });
        let defaults: ScadParams = serde_json::from_value(raw.clone()).unwrap();
        assert!(!defaults.laser_cutting);
        raw["laser_cutting"] = json!(true);
        let params: ScadParams = serde_json::from_value(raw).unwrap();
        assert!(params.laser_cutting);
        assert_eq!(serde_json::to_value(params).unwrap()["laser_cutting"], json!(true));
    }

    #[test]
    fn flat_sheet_defaults_off_and_keeps_its_size() {
        let mut raw = json!({
            "pcb_size_x": 20, "pcb_size_y": 20, "pcb_thickness": 1.6,
            "pcb_pocket_clearance": 0.2, "screw_spacing": 40,
            "base_height": 4, "top_cover_height": 4, "jig_size": 100
        });
        let defaults: ScadParams = serde_json::from_value(raw.clone()).unwrap();
        assert!(!defaults.stencil_flat_sheet);
        assert!(serde_json::to_value(defaults).unwrap().get("stencil_sheet_x").is_none());
        raw["stencil_flat_sheet"] = json!(true);
        raw["stencil_sheet_x"] = json!(120.0);
        raw["stencil_sheet_y"] = json!(80.0);
        let params: ScadParams = serde_json::from_value(raw).unwrap();
        let value = serde_json::to_value(params).unwrap();
        assert_eq!(value["stencil_flat_sheet"], json!(true));
        assert_eq!((&value["stencil_sheet_x"], &value["stencil_sheet_y"]), (&json!(120.0), &json!(80.0)));
    }

    #[test]
    fn stencil_filter_defaults_on_and_respects_explicit_disable() {
        let mut raw = json!({
            "pcb_size_x": 20, "pcb_size_y": 20, "pcb_thickness": 1.6,
            "pcb_pocket_clearance": 0.2, "screw_spacing": 40,
            "base_height": 4, "top_cover_height": 4, "jig_size": 100,
            "stencil_pads_top": [{"type": "circle", "polarity": "D", "parts": []}]
        });
        let defaults: ScadParams = serde_json::from_value(raw.clone()).unwrap();
        assert!(defaults.stencil_filter_test_points);
        assert_eq!(defaults.nut_pocket_clearance, 0.2);
        assert_eq!(defaults.post_clearance, 0.225);
        assert_eq!(defaults.stencil_pads_top[0]["type"], "circle");
        raw["stencil_filter_test_points"] = json!(false);
        raw["nut_pocket_clearance"] = json!(0.35);
        raw["post_clearance"] = json!(0.15);
        let explicit: ScadParams = serde_json::from_value(raw).unwrap();
        assert!(!explicit.stencil_filter_test_points);
        assert_eq!(explicit.nut_pocket_clearance, 0.35);
        assert_eq!(explicit.post_clearance, 0.15);
    }

    #[test]
    fn eject_hole_diameter_defaults_to_legacy_auto_and_roundtrips_manual_mm() {
        let mut raw = json!({
            "pcb_size_x": 20, "pcb_size_y": 20, "pcb_thickness": 1.6,
            "pcb_pocket_clearance": 0.2, "screw_spacing": 40,
            "base_height": 4, "top_cover_height": 4, "jig_size": 100
        });
        let defaults: ScadParams = serde_json::from_value(raw.clone()).unwrap();
        assert_eq!(defaults.eject_hole_diameter, 0.0);
        assert_eq!(defaults.eject_slot_width, 22.0);
        raw["eject_hole_diameter"] = json!(16.5);
        raw["eject_slot_width"] = json!(0);
        let manual: ScadParams = serde_json::from_value(raw.clone()).unwrap();
        let serialized = serde_json::to_value(manual).unwrap();
        assert_eq!(serialized["eject_hole_diameter"], json!(16.5));
        assert_eq!(serialized["eject_slot_width"], json!(0.0));
        for invalid in [json!(null), json!(true), json!("12")] {
            raw["eject_hole_diameter"] = invalid;
            assert!(serde_json::from_value::<ScadParams>(raw.clone()).is_err());
        }
    }

    #[test]
    fn component_relief_defaults_off_and_roundtrips_regions() {
        let mut raw = json!({
            "pcb_size_x": 20, "pcb_size_y": 20, "pcb_thickness": 1.6,
            "pcb_pocket_clearance": 0.2, "screw_spacing": 40,
            "base_height": 4, "top_cover_height": 4, "jig_size": 100
        });
        let defaults: ScadParams = serde_json::from_value(raw.clone()).unwrap();
        assert!(!defaults.component_relief_enabled);
        assert_eq!(defaults.jig_print_side, JigPrintSide::Top);
        assert_eq!(defaults.component_relief_depth, 3.0);
        assert!(defaults.component_relief_regions.is_empty());
        raw["component_relief_enabled"] = json!(true);
        raw["component_relief_depth"] = json!(5.5);
        raw["jig_print_side"] = json!("bottom");
        raw["component_relief_regions"] = json!([
            {"id":"chip-1","shape":"rect","x":1.0,"y":-2.0,"width":8.0,"height":6.0},
            {"id":"chip-2","shape":"circle","x":-3.0,"y":4.0,"width":5.0,"height":5.0,"depth":2.5},
            {"id":"chip-3","shape":"polygon","x":2.0,"y":2.0,"width":4.0,"height":4.0,
             "points":[[0.0,0.0],[4.0,0.0],[4.0,2.0],[2.0,2.0],[2.0,4.0],[0.0,4.0]],"depth":8.0},
            {"id":"chip-4","shape":"rect","x":5.0,"y":6.0,"width":2.0,"height":3.0,
             "depth":12.0,"through":true}
        ]);
        let params: ScadParams = serde_json::from_value(raw.clone()).unwrap();
        assert!(params.component_relief_enabled);
        assert_eq!(params.jig_print_side, JigPrintSide::Bottom);
        assert!(params.component_relief_regions[0].points.is_empty());
        assert_eq!(params.component_relief_regions[0].depth, None);
        assert_eq!(params.component_relief_regions[1].depth, Some(2.5));
        assert_eq!(params.component_relief_regions[2].depth, Some(8.0));
        assert!(!params.component_relief_regions[0].through);
        assert!(params.component_relief_regions[3].through);
        assert_eq!(params.component_relief_regions[3].depth, Some(12.0));
        assert!(matches!(params.component_relief_regions[2].shape, ComponentReliefShape::Polygon));
        assert_eq!(params.component_relief_regions[2].points.len(), 6);
        let serialized = serde_json::to_value(params).unwrap();
        assert_eq!(serialized["component_relief_regions"], raw["component_relief_regions"]);
        assert_eq!(serialized["component_relief_depth"], json!(5.5));
        raw["jig_print_side"] = json!("invalid");
        assert!(serde_json::from_value::<ScadParams>(raw).is_err());
    }

    #[test]
    fn pcb_placement_is_optional_and_roundtrips() {
        let mut raw = json!({
            "pcb_size_x": 20, "pcb_size_y": 30, "pcb_thickness": 1.6,
            "pcb_pocket_clearance": 0.2, "screw_spacing": 40,
            "base_height": 4, "top_cover_height": 4, "jig_size": 140
        });
        let centred: ScadParams = serde_json::from_value(raw.clone()).unwrap();
        assert_eq!(centred.pcb_placement, None);
        assert!(serde_json::to_value(centred).unwrap().get("pcb_placement").is_none());
        raw["pcb_placement"] = json!({"x": -10.5, "y": 0.9, "quarter": 2});
        let placed: ScadParams = serde_json::from_value(raw.clone()).unwrap();
        assert_eq!(placed.pcb_placement, Some(PcbPlacement { x: -10.5, y: 0.9, quarter: 2, stencil_flipped: false }));
        assert_eq!(serde_json::to_value(placed).unwrap()["pcb_placement"], raw["pcb_placement"]);
        raw["pcb_placement_peer"] = json!({"x": 2.0, "y": 24.5, "quarter": 1});
        let shared = serde_json::from_value::<ScadParams>(raw.clone()).unwrap();
        assert_eq!(serde_json::to_value(shared).unwrap()["pcb_placement_peer"], raw["pcb_placement_peer"]);
        raw["pcb_placement_peer"] = json!(null);
        let one_side = serde_json::from_value::<ScadParams>(raw.clone()).unwrap();
        assert!(serde_json::to_value(one_side).unwrap().get("pcb_placement_peer").is_none());
        raw["pcb_placement"] = json!(null);
        assert_eq!(serde_json::from_value::<ScadParams>(raw).unwrap().pcb_placement, None);
    }

    #[test]
    fn shared_stencil_tray_preserves_both_poses_and_relief_plans() {
        let mut raw = json!({
            "pcb_size_x": 50, "pcb_size_y": 24, "pcb_thickness": 1.6,
            "pcb_pocket_clearance": 0.2, "screw_spacing": 40,
            "base_height": 4, "top_cover_height": 4, "jig_size": 140
        });
        let legacy = serde_json::to_value(serde_json::from_value::<ScadParams>(raw.clone()).unwrap()).unwrap();
        assert!(legacy.get("shared_stencil_tray").is_none());
        assert!(legacy.get("component_relief_regions_peer").is_none());
        raw["shared_stencil_tray"] = json!(true);
        raw["component_relief_enabled"] = json!(true);
        raw["insert_height"] = json!(12.5);
        raw["jig_print_side"] = json!("top");
        raw["pcb_placement"] = json!({"x": 0.2, "y": 22.05, "quarter": 2, "stencil_flipped": true});
        raw["pcb_placement_peer"] = json!({"x": 0.0, "y": -22.13, "quarter": 2, "stencil_flipped": true});
        raw["component_relief_regions"] = json!([
            {"id":"overhang", "shape":"rect", "x":1.0,"y":2.0,"width":3.0,"height":4.0,"depth":2.5,"overhang":true}
        ]);
        raw["component_relief_regions_peer"] = json!([
            {"id":"switch", "shape":"circle", "x":-1.0,"y":-2.0,"width":4.0,"height":4.0,"depth":1.0,"through":true},
            {"id":"antenna", "shape":"rect", "x":24.0,"y":2.0,"width":6.0,"height":4.0,"depth":3.0,"overhang":true}
        ]);
        let round_tripped = serde_json::to_value(serde_json::from_value::<ScadParams>(raw.clone()).unwrap()).unwrap();
        for key in ["shared_stencil_tray", "jig_print_side", "insert_height", "pcb_placement", "pcb_placement_peer",
            "component_relief_regions", "component_relief_regions_peer"] {
            assert_eq!(round_tripped[key], raw[key], "{key}");
        }
    }

    #[test]
    fn component_relief_polygon_points_require_coordinate_pairs() {
        let malformed = json!({
            "id":"polygon", "shape":"polygon", "x":0.0, "y":0.0,
            "width":4.0, "height":4.0, "points":[[0.0,0.0],[4.0,0.0,1.0],[0.0,4.0]]
        });
        assert!(serde_json::from_value::<ComponentReliefRegion>(malformed).is_err());
    }

    #[test]
    fn component_relief_overhang_roundtrips_and_only_accepts_booleans() {
        let mut raw = json!({"id":"antenna", "shape":"polygon", "x":24.0,"y":3.0,
                             "width":6.0,"height":4.0,"depth":3.0,
                             "points":[[21.0,1.0],[27.0,1.0],[27.0,5.0],[21.0,5.0]]});
        let roundtrip = |value: &serde_json::Value| {
            serde_json::to_value(serde_json::from_value::<ComponentReliefRegion>(value.clone()).unwrap()).unwrap()
        };
        assert_eq!(roundtrip(&raw), raw);
        raw["overhang"] = json!(false);
        assert!(roundtrip(&raw).get("overhang").is_none());
        raw["overhang"] = json!(true);
        assert_eq!(roundtrip(&raw), raw);
        for invalid in [json!(null), json!(0), json!(1), json!("true")] {
            raw["overhang"] = invalid;
            assert!(serde_json::from_value::<ComponentReliefRegion>(raw.clone()).is_err());
        }
    }

    #[test]
    fn component_relief_through_requires_bool_and_omits_false() {
        let mut raw = json!({"id":"chip", "shape":"rect", "x":0.0, "y":0.0,
                             "width":4.0, "height":3.0, "depth":6.0, "through":false});
        let region: ComponentReliefRegion = serde_json::from_value(raw.clone()).unwrap();
        assert!(!region.through);
        let serialized = serde_json::to_value(region).unwrap();
        assert!(serialized.get("through").is_none());
        assert_eq!(serialized["depth"], json!(6.0));
        for invalid in [json!(null), json!(0), json!(1), json!("true")] {
            raw["through"] = invalid;
            assert!(serde_json::from_value::<ComponentReliefRegion>(raw.clone()).is_err());
        }
    }
}
