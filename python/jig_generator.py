#!/usr/bin/env python3
"""
PCB 钢网夹具生成器 v2 - 基于 build123d + Shapely(参考商用件逆向结构)

结构(商用钢网夹解码结果):
  - insert: PCB 托盘底板(R5 圆角)+ 中央凸台(PCB 槽在凸台顶面,深=板厚,PCB 与凸台顶齐平)
            + 双梯形取放缺口(槽边两个对称 U 型缺口,手指抠板)
            + 底部圆形顶出孔(推出 PCB)
            + 4 角空心定位柱(一体免螺丝,外Ø9/内Ø5,向上穿过 base / cover 角孔
              用于夹紧组件落位)+ 板内孔挖穿(顶出/透锡)
  - cover:  A 面顶盖,窗口 = 凸台+0.4(与 base 同一多边形,叠合孔口重合),45° 全高倒角
            (顶开口四角圆角半径与窗口一致,直边壁开口向上张开)
            + 4 角定位柱过孔(默认 Ø9.45)+ 周圈夹紧螺丝过孔
  - base:   B 面底座,窗口 = 凸台+0.4,顶缘反向拔模(底面开口更大)+ 周圈螺丝孔
            + 4 角定位柱孔(默认 Ø9.45,与 cover 一一对应)

装配(A 面印刷,自下而上):PCB 托盘(insert) → B 面底座(base) → 金属钢网 →
A 面顶盖(cover)。周圈螺丝穿过顶盖和底座,将钢网夹紧在底座与顶盖之间；
托盘上的 4 根一体空心定位柱穿过底座和顶盖对应孔,将夹好的组件定位后
落到 PCB 托盘上。四角柱是定位结构,不是螺丝。
"""
import argparse
import copy
import json
import math
import os
import sys
from itertools import groupby
from pathlib import Path


def _defer_unused_sklearn():
    """build123d 0.12 imports scikit-learn only for its STL-to-BREP importer,
    which Mason never calls. Loading it costs ~0.5s on every worker start.

    Returns a cleanup callback: the placeholder exists only while build123d is
    being imported, so later code always sees the real package. Other build123d
    versions may use scikit-learn elsewhere and keep the regular import.
    """
    from importlib.metadata import PackageNotFoundError, version
    from types import ModuleType
    try:
        supported = version("build123d") == "0.12.0"
    except PackageNotFoundError:
        supported = False
    if not supported or "sklearn" in sys.modules:
        return lambda: None

    def dbscan(*args, **kwargs):
        from sklearn.cluster import DBSCAN
        return DBSCAN(*args, **kwargs)

    package, cluster = ModuleType("sklearn"), ModuleType("sklearn.cluster")
    package.__path__ = []
    package.cluster, cluster.DBSCAN = cluster, dbscan
    placeholders = {"sklearn": package, "sklearn.cluster": cluster}
    sys.modules.update(placeholders)

    def restore():
        for name, module in placeholders.items():
            if sys.modules.get(name) is module:
                del sys.modules[name]
    return restore


_restore_sklearn = _defer_unused_sklearn()
try:
    import build123d as bd
finally:
    _restore_sklearn()
from build123d import (
    Cylinder, Axis, Mode,
    BuildPart, BuildSketch, BuildLine,
    Plane, Polyline, Rectangle, RectangleRounded, make_face, add, chamfer,
    extrude, export_stl, export_step, loft,
)
# OCC 原生 API:焊盘开孔性能关键路径(build123d 构建器随面数二次方变慢,
# 千级焊盘时不可用;OCP 直连构建 <1s,配合 Glue 并行布尔再快 ~4 倍)
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakePolygon, BRepBuilderAPI_MakeFace
from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse
from OCP.BOPAlgo import BOPAlgo_GlueEnum
from OCP.TopTools import TopTools_ListOfShape
from OCP.TopAbs import TopAbs_ShapeEnum
from OCP.BRep import BRep_Builder
from OCP.gp import gp_Pnt, gp_Vec, gp_Trsf, gp_Ax1, gp_Dir
from OCP.TopoDS import TopoDS_Compound, TopoDS
from OCP.TopLoc import TopLoc_Location
from OCP.TopExp import TopExp_Explorer
# STL 导出用 OCC 原生网格化:build123d export_stl 默认 1e-3 相对偏差,
# 千孔钢网网格化 66s;绝对偏差 0.01 只要 6.7s 且三角数几乎不变
# (绝大多数面是平面多边形,对偏差不敏感)
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.StlAPI import StlAPI_Writer
from shapely.geometry import Polygon as ShapelyPolygon
from shapely.geometry import box as shapely_box
from shapely.geometry import Point as ShapelyPoint
from shapely.geometry import LineString as ShapelyLineString
from shapely.geometry.polygon import orient as shapely_orient
from shapely.errors import ShapelyError
from shapely.ops import unary_union as shapely_union
from shapely.affinity import rotate as shapely_rotate
from shapely.affinity import scale as shapely_scale_aff
from shapely.affinity import translate as shapely_translate
from shapely.strtree import STRtree

# ---------------------------------------------------------------------------
# 公共几何工具
# ---------------------------------------------------------------------------

# 周圈螺丝规格表(机丝 GB/T 5277 + 六角螺母 GB/T 6170)
# 孔径 = clearance(机丝顺利穿过);螺母对边/厚度用于底面六角反沉孔
SCREW_SPECS = {
    "M2.5": {"hole_d": 2.7, "nut_across": 4.5, "nut_height": 2.0},
    "M3":   {"hole_d": 3.2, "nut_across": 5.5, "nut_height": 2.4},
    "M3.5": {"hole_d": 3.7, "nut_across": 6.0, "nut_height": 2.8},
    "M4":   {"hole_d": 4.3, "nut_across": 7.0, "nut_height": 3.2},
    "M5":   {"hole_d": 5.3, "nut_across": 8.0, "nut_height": 4.7},
}


def peri_screw_params(p):
    """根据 screw_spec 返回 (孔径, 螺母对边, 螺母厚度)。
    若用户在高级区手动覆盖了 peri_screw_d / nut_* 数值,以用户值为准
    (前端 watcher 会在 screw_spec 变化时同步覆写这三个高级值,
    所以这里默认行为等价于查表;只在调用方不传 screw_spec 的旧调用里兜底)。"""
    spec = str(p.get("screw_spec", "M3")).strip().upper()
    s = SCREW_SPECS.get(spec, SCREW_SPECS["M3"])
    return (
        float(p.get("peri_screw_d", s["hole_d"])),
        float(p.get("nut_across_flats", s["nut_across"])),
        float(p.get("nut_height", s["nut_height"])),
    )


def poly_solid(coords, height):
    """2D 点列 → extruded solid(z: 0..height)。失败返回 None。"""
    pts = list(coords)
    if len(pts) > 1 and pts[0] == pts[-1]:
        pts = pts[:-1]
    # 去除连续重复点(浮点容差),避免退化边
    cleaned = [pts[0]]
    for x, y in pts[1:]:
        px, py = cleaned[-1]
        if abs(x - px) > 1e-6 or abs(y - py) > 1e-6:
            cleaned.append((x, y))
    pts = cleaned
    if len(pts) < 3:
        return None
    try:
        with BuildPart() as p:
            with BuildSketch(Plane.XY) as s:
                with BuildLine() as l:
                    Polyline(*[bd.Vector(x, y, 0) for x, y in pts], close=True)
                make_face()
            extrude(amount=height)
        return p.part
    except Exception:
        return None


def rounded_square_solid(size, height, radius):
    """圆角正方形底板(z: 0..height)"""
    r = min(radius, size / 2 - 0.5, height)
    with BuildPart() as p:
        with BuildSketch(Plane.XY) as s:
            if r == 0:
                Rectangle(size, size)
            else:
                RectangleRounded(size, size, r)
        extrude(amount=height)
    return p.part


def loft_cone(coords_bot, coords_top, z_bot, z_top):
    """两截面间的直纹放样锥台(截面按同构模板生成,顶点一一对应防扭曲)"""
    with BuildPart() as p:
        with BuildSketch(Plane.XY.offset(z_bot)) as s:
            with BuildLine() as l:
                Polyline(*[bd.Vector(x, y, 0) for x, y in coords_bot], close=True)
            make_face()
        with BuildSketch(Plane.XY.offset(z_top)) as s:
            with BuildLine() as l:
                Polyline(*[bd.Vector(x, y, 0) for x, y in coords_top], close=True)
            make_face()
        loft(ruled=True)
    return p.part


RES = 6  # buffer 圆弧每象限段数(模块级:rounded_rect_poly 与 get_polys 共用)


def stencil_half_xy(p):
    """钢网外缘半长 / 半宽(mm),居中坐标系。

    优先读 stencil_size_x / stencil_size_y(矩形钢网,长宽可不等);
    参数 stencil_size(单值正方形)两轴兜底，兼容独立建模脚本的输入。
    两轴都取不到时返回 (0, 0) —— 表示『非独立模式』,外框改由
    板框 + 边框宽推导(见 compute_frame_poly 的分支 2)。
    """
    legacy = float(p.get("stencil_size", 0.0) or 0.0)
    sx = float(p.get("stencil_size_x", 0.0) or 0.0) or legacy
    sy = float(p.get("stencil_size_y", 0.0) or 0.0) or legacy
    return sx / 2.0, sy / 2.0


def compute_frame_poly(p):
    """PCB 钢网外框多边形 —— build_stencil 实体构造 + get_polys 反向
    钳制凸台共用 —— 物理约束『platter ≤ frame - 唇』的单一来源。

    钢网外缘来源:
      1) stencil_size_x/y > 0(独立模式):用户直接给钢网长宽 —— 构建一个
         圆角矩形(长宽可不等)作为 frame,不再用 frame_width 推导
      2) 否则(frame_width 路径):板框 + pocket_clearance + stencil_frame_width,
         外角圆角 stencil_corner_radius;形状选项 stencil_frame_shape
         (outline/rect)生效
    """
    hx, hy = stencil_half_xy(p)
    if hx > 0 and hy > 0:
        # 独立模式:frame = 用户给定长宽的圆角矩形,作为夹具装配真实钢网外缘
        r_frame = max(0.0, min(float(p.get("stencil_corner_radius", 3.0)), 20.0))
        return rounded_rect_poly(-hx, -hy, hx, hy, r_frame)
    pocket_clr = float(p.get("pocket_clearance", 0.1))
    frame_w = float(p.get("stencil_frame_width", 12.0))
    outline_pts = p.get("pcb_outline_points", [])
    if len(outline_pts) >= 3:
        base_poly = ShapelyPolygon(outline_pts)
        if not base_poly.is_valid:
            base_poly = base_poly.buffer(0)
    else:
        w, h = p["pcb_size_x"] / 2, p["pcb_size_y"] / 2
        base_poly = shapely_box(-w, -h, w, h)
    frame_poly = base_poly.buffer(
        pocket_clr + frame_w, join_style=2, resolution=RES
    ).simplify(0.02)
    if str(p.get("stencil_frame_shape", "outline")).strip().lower() == "rect":
        minx, miny, maxx, maxy = frame_poly.bounds
        frame_poly = shapely_box(minx, miny, maxx, maxy)
    r_frame = max(0.0, min(float(p.get("stencil_corner_radius", 3.0)), 20.0))
    if r_frame > 0.05:
        fr_inner = frame_poly.buffer(-r_frame, join_style=2, resolution=RES)
        if not fr_inner.is_empty:
            frame_poly = fr_inner.buffer(
                r_frame, join_style=1, resolution=RES
            ).simplify(0.02)
    return frame_poly


def slot_half_extents(p, slot_poly):
    """Half extents of the platter that must contain the PCB slot, and its centre.

    Normally the platter is centred on the slot. When the board is placed off
    the stencil centre (pcb_placed), the platter, window and stencil stay
    centred on the jig and the half extents become the slot's reach from it.
    """
    minx, miny, maxx, maxy = slot_poly.bounds
    if p.get("pcb_placed", False):
        peer_hx, peer_hy = p.get("_peer_slot_half_xy", (0.0, 0.0))
        return max(-minx, maxx, peer_hx), max(-miny, maxy, peer_hy), 0.0, 0.0
    return (maxx - minx) / 2, (maxy - miny) / 2, (minx + maxx) / 2, (miny + maxy) / 2


def plater_radius(p, slot_poly, frame_poly=None):
    """凸台逐轴外扩量与圆角半径 —— get_polys / build_cover 共用,
    物理约束『凸台顶面 ⊇ PCB 槽』且『钢网外缘 - 唇 = 凸台外缘』的单一来源。

    凸台为矩形(跟随钢网长宽),半宽逐轴推导:
      - 独立模式(用户给了钢网长宽):
          platter_half = max(stencil_half - lip, slot_half)
        即从钢网外缘向内缩一个唇宽(单条滑块,四边一致),同时不得小于
        PCB 槽半宽 —— 否则 PCB 边缘悬空、无法被托住。
      - 非独立模式(无用户钢网尺寸):退回 platter_margin 作为最低外扩量兜底。

    返回 (margin_x, margin_y, r):逐轴外扩量(相对槽半宽)与凸台圆角半径。
    """
    slot_hx, slot_hy, _cx, _cy = slot_half_extents(p, slot_poly)
    lip = float(p.get("stencil_lip", 0.0) or 0.0)
    margin_min = float(p.get("platter_margin", 0.0) or 0.0)
    shx, shy = stencil_half_xy(p)
    radius = p.get("platter_corner_radius", 4.5)
    # Explicit zero means square corners; retain the legacy fallback for empty values.
    if not (isinstance(radius, (int, float)) and not isinstance(radius, bool) and radius == 0):
        radius = radius or 4.5
    radius = float(radius)
    if "_peer_slot_half_xy" in p:
        rim, compact = _shared_slot_profile(p, radius, min(shx - slot_hx, shy - slot_hy))
        p["_compact_stencil_frame"] = compact
        if compact:
            radius = 0.0
    else:
        rim = 0.0
    if shx > 0 and shy > 0:
        platter_hx = max(shx - lip, slot_hx + rim)
        platter_hy = max(shy - lip, slot_hy + rim)
    else:
        # 无用户钢网尺寸(钢网模式 / 旧数据)→ platter_margin 兜底外扩
        platter_hx = slot_hx + margin_min
        platter_hy = slot_hy + margin_min
    margin_x = max(0.0, platter_hx - slot_hx)
    margin_y = max(0.0, platter_hy - slot_hy)
    # 兼容字段:有效唇宽 / 有效台阶宽写回(项目文件回显);
    # 唇宽取两轴更紧的一侧,保证任何一轴都不出现负唇
    if not p.get("pcb_placed", False):
        if shx > 0 and shy > 0:
            p["stencil_lip"] = max(0.0, min(shx - platter_hx, shy - platter_hy))
        else:
            p["stencil_lip"] = lip
    p["platter_margin"] = min(margin_x, margin_y)
    # 4 角定位柱用:沿对角线取两轴较大半宽(保守,不与凸台角部相撞)
    p["platter_half_for_post"] = max(platter_hx, platter_hy)
    r = min(radius, min(platter_hx, platter_hy) - 0.5)
    return margin_x, margin_y, max(0.0, r)


def rounded_rect_poly(minx, miny, maxx, maxy, r):
    """圆角矩形(RES 离散 + simplify,与 get_polys 同源;r≤0.05 退化为直角)"""
    if r > 0.05:
        return shapely_box(minx + r, miny + r, maxx - r, maxy - r).buffer(
            r, join_style=1, resolution=RES
        ).simplify(0.02)
    return shapely_box(minx, miny, maxx, maxy)


def _pcb_slot_poly(p):
    """The manufacturing slot: repaired board outline plus assembly clearance."""
    if "_reversible_slot" in p:
        return p["_reversible_slot"], True
    outline = p.get("pcb_outline_points", [])
    is_shaped = len(outline) >= 3
    if is_shaped:
        base_poly = ShapelyPolygon(outline)
        if not base_poly.is_valid:
            base_poly = base_poly.buffer(0)
    else:
        w, h = p["pcb_size_x"] / 2, p["pcb_size_y"] / 2
        base_poly = shapely_box(-w, -h, w, h)

    slot_poly = base_poly.buffer(p["pcb_pocket_clearance"], join_style=1, resolution=RES).simplify(0.02)
    if slot_poly.is_empty:
        raise ValueError("PCB 槽多边形为空")
    return slot_poly, is_shaped


BASE_WINDOW_BEVEL = 1.0  # Expansion at the top (stencil contact) face of B.
COVER_LOFT_PAD = 0.2
COVER_BEVEL_OFFSET = 0.4
MIN_STENCIL_GRIP = 1.0
STENCIL_GRIP_EPSILON = 1e-6


def _normal_stencil_contact_allowance(p):
    cover_h = float(p["top_cover_height"])
    base_h = float(p["base_height"])
    cover_opening = COVER_LOFT_PAD + (cover_h - COVER_BEVEL_OFFSET) * COVER_LOFT_PAD / (cover_h + 2 * COVER_LOFT_PAD)
    # The base bevel falls back to a straight wall when the base is too thin.
    base_opening = BASE_WINDOW_BEVEL if base_h > BASE_WINDOW_BEVEL else 0.0
    return max(cover_opening, base_opening)


def _has_stencil_grip(grip):
    return math.isfinite(grip) and grip >= MIN_STENCIL_GRIP - STENCIL_GRIP_EPSILON


def _validate_placed_stencil_grip(p, win_hx, win_hy):
    """Both frames must overlap the sheet at their actual mating faces."""
    shx, shy = stencil_half_xy(p)
    if not all(math.isfinite(v) and v > 0 for v in (shx, shy)):
        raise ValueError("请填写钢网实际长宽后再设置 PCB 位置")
    opening = 0.0 if p.get("_compact_stencil_frame") else _normal_stencil_contact_allowance(p)
    grip = min(shx - win_hx, shy - win_hy) - opening
    if not _has_stencil_grip(grip):
        raise ValueError(f"A/B 框压紧钢网的边宽不足 {MIN_STENCIL_GRIP:g} mm，请调整 PCB 位置、钢网尺寸或夹取唇宽")


def get_polys(p):
    """计算 PCB 槽 / 凸台 / 窗口 的 Shapely 多边形(居中坐标系)

    返回 (slot_poly, platter_poly, window_poly, is_shaped)
    性能:buffer 的圆角离散 + simplify(0.02) 压共线点 —— 否则 100+ 顶点的
    轮廓会让 OCC 的 extrude/chamfer 慢一个数量级(7s → 亚秒)。

    物理约束链(自上而下):
      jig 螺丝带  ⊃  螺丝孔(jig/2 - 10 圆心) ——
      A/B 框窗口(压钢网外缘)  ⊃  钢网  ⊆  凸台顶面外扩台阶
      凸台顶面外扩  ⊃  PCB 槽
    即:螺丝夹紧 A/B 框 —— A/B 框窗口靠唇(用户调节)压在钢网外缘上,
    钢网坐在凸台顶面四周的外扩台阶上(被凸台托住),A/B 框与凸台同号,
    不需要 frame ⊂ window 的硬约束。
    """
    slot_poly, is_shaped = _pcb_slot_poly(p)

    # 钢网外框:build_stencil 与 get_polys 共用同一多边形(compute_frame_poly),
    # 凸台 margin 由 frame 反向钳制 —— 修改 frame_width/frame_shape 后,凸台
    # 会自动扩张或收缩,保证『platter + 唇 ⊂ frame』
    frame_poly = compute_frame_poly(p)

    # 凸台 = 矩形(跟随钢网长宽),半宽逐轴 = max(stencil_half - lip, slot_half)
    # —— 不跟随板框形状:异形板(圆/异形轮廓)的托盘面仍是规整矩形,
    # 且钢网是矩形,矩形凸台四边支撑唇均匀一致。
    margin_x, margin_y, r = plater_radius(p, slot_poly, frame_poly=frame_poly)
    slot_hx, slot_hy, cx, cy = slot_half_extents(p, slot_poly)
    half_x = slot_hx + margin_x  # = platter_half_x
    half_y = slot_hy + margin_y  # = platter_half_y
    platter_poly = rounded_rect_poly(
        cx - half_x, cy - half_y, cx + half_x, cy + half_y, r
    )

    # A/B 框窗口 = 凸台外缘逐轴 + window_gap(默认 0.5mm,机械余量):
    #   物理上 A/B 框中间的开孔是『漏出钢网/PCB 的工作窗口』,
    #   A/B 框四周压在凸台外缘的台阶上 → 窗口必须 ≥ 凸台外缘;
    #   钢网是放在凸台顶面 + PCB 上方的薄片,不穿过 A/B 框中间,
    #   所以 A/B 框窗口不需要跟随 stencil_size(否则会出现"凸台缩窗口
    #   不缩"的台阶,视觉割裂)。
    window_gap = float(p.get("window_gap", 0.5))
    win_hx = half_x + window_gap
    win_hy = half_y + window_gap
    if p.get("pcb_placed", False):
        _validate_placed_stencil_grip(p, win_hx, win_hy)
    window_poly = rounded_rect_poly(
        cx - win_hx, cy - win_hy, cx + win_hx, cy + win_hy,
        min(r, window_gap + 0.5),
    )

    # 兼容字段:有效外扩量 / 槽半宽回写(项目文件兼容 + 角柱兜底路径)
    p["platter_margin"] = min(margin_x, margin_y)
    p["slot_half_max"] = max(slot_hx, slot_hy)
    # 给 corner_screw_positions 提供凸台半宽(沿对角线,取两轴较大值)
    p["platter_half_for_post"] = max(half_x, half_y)
    p["_platter_radius"] = r

    return slot_poly, platter_poly, window_poly, is_shaped


def post_hole_radius(p=None):
    """Use the same radial fit allowance for layout protection and actual holes."""
    p = p or {}
    return p.get("corner_screw_d", 5.0) / 2 + 2.0 + p.get("post_clearance", 0.225)


def corner_screw_positions(window_poly, jig, p=None):
    """4 角定位柱位置:紧贴夹具 4 角(沿对角线),post(半径 corner_d/2+2)圆心
    到两边各留 7mm,外缘 R5 圆角自然包容。
    窗口过大时沿对角线内收到窗口外,保证定位柱不悬空;
    但不能过远,避免 boss 与底板外缘 R5 圆角重叠而失去突出(到外缘
    直线的距离 ≥ R + r_post + 1.0 安全余量)。
    物理不变量:
      1) boss 必须落在底板外缘圆角之外,否则被几何覆盖掉;
      2) boss 整体在凸台(platter)外 —— 否则与凸台圆角面撞车,
         insert 顶面上 post 圆柱面侵入凸台,印出来的夹具 4 角柱体与
         凸台融合成一体,失去"独立定位柱"功能;
      3) boss 整体在窗口外 —— base/cover 上的定位柱孔(半径 r_hole)
         不能与窗口壁相交,否则孔部分落入窗口无法成形。
    """
    win_half = max(window_poly.bounds[2], window_poly.bounds[3])
    # boss 与外缘参数(默认 5)
    r_post = (p or {}).get("corner_screw_d", 5.0) / 2 + 2.0  # d/2+2
    r_hole = post_hole_radius(p)
    r_out = (p or {}).get("outer_corner_radius", 5.0)
    # 凸台半宽(沿对角线,platter = 圆角矩形,半宽 = slot/2 + lip 钳到 frame)
    plater_half = (p or {}).get("platter_half_for_post", None)
    if plater_half is None:
        # 兜底:从凸台外扩量与槽半宽推算(与 get_polys 同源)
        slot_half = (p or {}).get("slot_half_max", None)
        lip = (p or {}).get("stencil_lip", 1.5)
        if slot_half is None or slot_half <= 0:
            plater_half = win_half  # 不可得时用窗口兜底(略保守)
        else:
            shx, shy = stencil_half_xy(p or {})
            stencil_half = max(shx, shy)
            frame_half = stencil_half if stencil_half > 0 else slot_half + (p or {}).get("stencil_frame_width", 5.0)
            margin = max(lip, frame_half - slot_half)
            plater_half = slot_half + margin
    r_platter_corner = (p or {}).get("platter_corner_radius", 4.5)
    # 默认:沿对角线内收 7mm(boss 圆心到两直边各 7mm)
    s = jig / 2 - 7.0
    # 内收保护(窗口轴向):boss 圆心到窗口轴向壁 ≥ r_hole,
    #   保证 base/cover 上的孔不与窗口壁相交
    if s < win_half + r_hole:
        s = win_half + r_hole
    # 内收保护(凸台对角线方向):boss 圆心沿对角线离凸台角部圆角面 ≥ r_post,
    #   保证 insert 上的 post 圆柱面与凸台(platter)圆角面无交集
    #   凸台角部圆角圆心 (plater_half - r_corner, plater_half - r_corner),
    #   boss 圆心 (s, s),沿对角线距离差 = √2·(s - (plater_half - r_corner))
    #   要 ≥ r_corner + r_post → s ≥ plater_half + r_post/√2 - r_corner·(1 - 1/√2)
    s_platter = plater_half + r_post / math.sqrt(2) - r_platter_corner * (1 - 1 / math.sqrt(2))
    if s < s_platter:
        s = s_platter
    # 底板外缘保护:boss 圆心距 jig 外缘直线距离 ≥ R + r_post + 1.0
    #   否则 boss 与底板外缘圆角完全重叠,被 plate 整体覆盖,Y=12 顶
    #   面无突出 → 失去定位柱功能
    s_outer = jig / 2 - (r_out + r_post + 1.0)
    if s > s_outer:
        s = s_outer
    return [(s, s), (s, -s), (-s, s), (-s, -s)]


def compute_perimeter_screw_positions(jig, window_poly, spacing):
    """周圈螺丝(B 面配置):孔带靠外 —— 螺丝圆心距外缘固定 10mm,
    窗口→螺丝之间的整条内侧带留给钢网夹紧(压紧区不打孔);
    行/列末端内收到 jig/2-14,与 4 角定位柱孔(默认 Ø9.45)保持净距;
    窗口过大(手动改小夹具)时贴窗口壁外移,保证孔壁与窗口壁 ≥4mm —— 与 TS screwPositions 同步改"""
    if spacing <= 0:
        return []
    minx, miny, maxx, maxy = window_poly.bounds
    band_x = max(jig / 2 - 10.0, maxx + 4.0)  # 左右列的 x(靠外)
    band_y = max(jig / 2 - 10.0, maxy + 4.0)  # 上下行的 y(靠外)
    limit = jig / 2 - 14  # 避开 4 角柱孔与外圆角
    if limit < spacing:
        # 只放中点一颗(小夹具),间距放不下第二颗
        if limit <= 0:
            return []
        return [(0.0, band_y), (0.0, -band_y), (band_x, 0.0), (-band_x, 0.0)]
    n = int(limit // spacing)
    positions = []
    seen = set()
    for i in range(-n, n + 1):
        c = i * spacing
        if abs(c) > limit:
            continue
        for x, y in [(c, band_y), (c, -band_y), (band_x, c), (-band_x, c)]:
            key = (round(x, 3), round(y, 3))
            if key not in seen:
                seen.add(key)
                positions.append((x, y))
    return positions


def _cylinders_at(positions, radius, height, z):
    """One cylinder instanced at every position."""
    if not positions:
        return []
    tool = Cylinder(radius, height)
    return [tool.moved(bd.Location((x, y, z))) for x, y in positions]


def _cut_all(part, tools):
    """Subtract all tools in one boolean.

    Cutting hole by hole re-intersects and cleans the growing solid every time;
    one multi-tool cut yields the same shape for a fraction of the cost.
    """
    return part - tools if tools else part


def chamfer_edges_at(part, z_level, length, max_radius):
    """对 z≈z_level 且 bbox 完全在 max_radius 内的边缘倒角(窗口缘,避开外缘)。

    用 bbox 而非中心半径过滤:窗口角弧边的中心距原点(~72)与外缘直边(~70)
    重叠,但窗口边整体落在窗口半宽内,外缘边总有一维抵到 jig 边界,可干净分离。
    """
    with BuildPart() as bp:
        add(part)
        edges = []
        for e in bp.edges():
            if abs(e.center().Z - z_level) > 0.1:
                continue
            bb = e.bounding_box()
            if max(abs(bb.min.X), abs(bb.max.X), abs(bb.min.Y), abs(bb.max.Y)) < max_radius:
                edges.append(e)
        if not edges:
            return part
        try:
            chamfer(edges, length=length)
        except Exception as e:  # noqa: BLE001
            print(f"[warn] chamfer({length}) 失败,保持直边: {type(e).__name__}: {e}", file=sys.stderr)
            return part
    return bp.part


INSERT_PLATTER_TOP_CHAMFER = 0.75
SHARED_SLOT_WALL = 0.4


def _shared_slot_rim(p, radius):
    """Clearance beyond the combined slot bounds for a continuous top lip.

    After the top bevel, the remaining corner radius still retreats from a
    square bounding-box corner. The diagonal allowance is conservative for
    both trays and matches the simplified polygon's straight edges and arcs.
    """
    # Use the same bevel allowance for both printing sides: their relief can
    # extend tray height differently, but their outer window must stay equal.
    bevel = INSERT_PLATTER_TOP_CHAMFER if p.get("base_height", 4.0) > INSERT_PLATTER_TOP_CHAMFER else 0.0
    corner = max(0.0, radius - bevel) * (1.0 - 1.0 / math.sqrt(2.0))
    return SHARED_SLOT_WALL + bevel + corner


def _shared_slot_profile(p, radius, edge_space):
    """Use a square, straight interface only if the normal profile will not fit.

    Test the profile at its actual maximum grip, independent of the user's lip
    setting. The final layout still checks the requested lip and gap; neither
    manufacturing clearance is reduced to make an invalid placement pass.
    """
    rim = _shared_slot_rim(p, radius)
    gap = float(p.get("window_gap", 0.5))
    compact = (not _has_stencil_grip(edge_space - rim - gap - _normal_stencil_contact_allowance(p))
               and _has_stencil_grip(edge_space - SHARED_SLOT_WALL - gap))
    return (SHARED_SLOT_WALL if compact else rim), compact


def chamfer_platter_top(part, total_h, length=INSERT_PLATTER_TOP_CHAMFER):
    """凸台顶外缘倒角(z=total_h,排除底板外缘:按半径区分不总是可靠,
    用边长 + 位置启发:凸台缘在 z=total_h 且不在 jig 外缘)"""
    with BuildPart() as bp:
        add(part)
        cands = []
        for e in bp.edges():
            c = e.center()
            if abs(c.Z - total_h) > 0.1:
                continue
            # 底板外缘(z=total_h 平面上不存在,底板在下方)——凸台顶面只有窗口外缘
            cands.append(e)
        if not cands:
            return part
        try:
            chamfer(cands, length=length)
        except Exception:
            pass
    return bp.part


# ---------------------------------------------------------------------------
# 部件构建
# ---------------------------------------------------------------------------

COMPONENT_RELIEF_FLOOR = 1.2
MAX_COMPONENT_RELIEF_REGIONS = 100
MAX_COMPONENT_RELIEF_POLYGON_POINTS = 128


def _jig_component_params(p):
    """Copy and orient jig-only inputs; the imported board stays in top-view coordinates.

    Calling a builder directly has the same orientation/height rules as build_part.
    Stencil builders do not enter this path, so their existing side transforms stay
    independent from the optional second-face tray.
    """
    enabled = p.get("component_relief_enabled", False)
    if not isinstance(enabled, bool):
        raise ValueError("元件避空开关必须为布尔值")
    if not enabled:
        return p
    side = p.get("jig_print_side", "top")
    if side not in ("top", "bottom"):
        raise ValueError("刷锡面必须为 top 或 bottom")
    depth = p.get("component_relief_depth", 3.0)
    if (isinstance(depth, bool) or not isinstance(depth, (int, float))
            or not math.isfinite(depth) or not 0.5 <= depth <= 20):
        raise ValueError("元件避空深度必须在 0.5~20 mm 之间")
    regions = p.get("component_relief_regions", [])
    if not isinstance(regions, list) or len(regions) > MAX_COMPONENT_RELIEF_REGIONS:
        raise ValueError("元件避空区域最多 100 个")
    ids = set()
    normalized_regions = []
    for region in regions:
        if not isinstance(region, dict):
            raise ValueError("元件避空区域格式不正确")
        identity = region.get("id")
        if (not isinstance(identity, str) or not identity or len(identity) > 128
                or identity in ids):
            raise ValueError("元件避空区域 ID 必须唯一且非空")
        ids.add(identity)
        if region.get("shape") not in ("rect", "circle", "polygon"):
            raise ValueError("元件避空区域仅支持矩形、圆形或多边形")
        normalized = dict(region)
        through = region.get("through", False)
        if not isinstance(through, bool):
            raise ValueError("元件避空区域的贯穿开关必须为布尔值")
        if through:
            normalized["through"] = True
        else:
            normalized.pop("through", None)
        overhang = region.get("overhang", False)
        if not isinstance(overhang, bool):
            raise ValueError("跨板边避空开关必须为布尔值")
        if overhang and through:
            raise ValueError("跨板边避空需要保留底板，请使用指定深度")
        if not overhang:
            normalized.pop("overhang", None)
        region_depth = region.get("depth", depth)
        if (isinstance(region_depth, bool) or not isinstance(region_depth, (int, float))
                or not math.isfinite(region_depth) or not 0.5 <= region_depth <= 20):
            raise ValueError("每个元件避空区域的深度必须在 0.5~20 mm 之间")
        normalized["depth"] = float(region_depth)
        if region["shape"] == "polygon":
            points = region.get("points")
            if not isinstance(points, list) or not 3 <= len(points) <= MAX_COMPONENT_RELIEF_POLYGON_POINTS:
                raise ValueError("多边形避空区域需要 3~128 个顶点")
            copied_points = []
            for point in points:
                if not isinstance(point, (list, tuple)) or len(point) != 2:
                    raise ValueError("多边形顶点必须为二维毫米坐标")
                if any(isinstance(value, bool) or not isinstance(value, (int, float))
                       or not math.isfinite(value) or abs(value) > 600 for value in point):
                    raise ValueError("多边形顶点坐标必须为 -600~600 mm 的有效数值")
                copied_points.append([float(point[0]), float(point[1])])
            # Keep the supplied ring exact; repairing it with buffer(0) would
            # silently change crossed edges into a different component pocket.
            if len({tuple(point) for point in copied_points}) != len(copied_points):
                raise ValueError("多边形避空区域不能包含重复顶点或重复边")
            if any(math.dist(start, end) <= 1e-6 for start, end in
                   zip(copied_points, copied_points[1:] + copied_points[:1])):
                raise ValueError("多边形避空区域不能包含退化边")
            polygon = ShapelyPolygon(copied_points)
            if not polygon.is_valid or not polygon.exterior.is_simple or polygon.area <= 1e-6:
                raise ValueError("多边形避空区域不能自交或退化，请保留有效面积")
            minx, miny, maxx, maxy = polygon.bounds
            normalized.update(points=copied_points, x=(minx + maxx) / 2,
                              y=(miny + maxy) / 2, width=maxx - minx, height=maxy - miny)
            normalized_regions.append(normalized)
            continue
        for key in ("x", "y", "width", "height"):
            value = region.get(key)
            if (isinstance(value, bool) or not isinstance(value, (int, float))
                    or not math.isfinite(value) or abs(value) > 600
                    or (key in ("width", "height") and value <= 0)):
                raise ValueError("元件避空区域尺寸和坐标必须为有效的毫米数值")
        if region["shape"] == "circle" and not math.isclose(
                region["width"], region["height"], rel_tol=0, abs_tol=1e-6):
            raise ValueError("圆形避空区域的长宽必须相同")
        normalized_regions.append(normalized)

    result = dict(p)
    result["component_relief_depth"] = float(depth)
    # Geometry in this copy is now in the printing view; never mutate caller data.
    result["jig_print_side"] = "top"
    result["component_relief_regions"] = normalized_regions
    if side == "bottom":
        result["pcb_outline_points"] = [[x, -y] for x, y in p.get("pcb_outline_points", [])]
        result["pcb_outline_holes"] = [
            [[x, -y] for x, y in ring] for ring in p.get("pcb_outline_holes", [])
        ]
        for region in result["component_relief_regions"]:
            region["y"] = -region["y"]
            if region["shape"] == "polygon":
                region["points"] = [[x, -y] for x, y in region["points"]]
    if regions:
        board_t = float(p["pcb_thickness"])
        requested_h = float(p["insert_height"])
        if not all(math.isfinite(value) and value > 0 for value in (board_t, requested_h)):
            raise ValueError("PCB 厚度和托盘高度必须为有效正数")
        blind_depths = [region["depth"] for region in normalized_regions if not region.get("through", False)]
        result["insert_height"] = (max(requested_h, board_t + max(blind_depths) + COMPONENT_RELIEF_FLOOR)
                                   if blind_depths else requested_h)
    return result


def _board_placement(p, key="pcb_placement"):
    """Validated board placement on the stencil, or None for a centred board.

    pcb_placement = {"x", "y", "quarter"}: the printing-view board is turned by
    quarter × 90° counter-clockwise, then moved by (x, y) mm from the stencil
    centre. It comes from a photo of the stencil or from manual entry.
    """
    placement = p.get(key)
    if placement is None:
        return None
    if not isinstance(placement, dict):
        raise ValueError("PCB 在钢网上的位置格式不正确")
    x, y, quarter = placement.get("x"), placement.get("y"), placement.get("quarter", 0)
    for value in (x, y):
        if (isinstance(value, bool) or not isinstance(value, (int, float))
                or not math.isfinite(value) or abs(value) > 300):
            raise ValueError("PCB 在钢网上的偏移必须为 -300~300 mm 的有效数值")
    if isinstance(quarter, bool) or quarter not in (0, 1, 2, 3):
        raise ValueError("PCB 在钢网上的旋转必须为 0/90/180/270 度")
    return float(x), float(y), int(quarter)


def _place_xy(x, y, placement):
    dx, dy, quarter = placement
    for _ in range(quarter):
        x, y = -y, x
    return [x + dx, y + dy]


def _placed_board_ring(ring, side, placement):
    return [_place_xy(x, -y if side == "bottom" else y, placement) for x, y in ring]


def _jig_placed_params(p):
    """Jig inputs in jig coordinates: printing-view board moved to its stencil position.

    Component relief is oriented first (canonical regions stay in imported
    top-view coordinates for the editor). A placed board is always oriented
    for its printing side, because the bottom-side copy on a stencil is only
    found under the flipped board, with or without relief pockets.
    """
    shared_tray = p.get("shared_stencil_tray", False)
    if not isinstance(shared_tray, bool):
        raise ValueError("共用托盘开关必须为布尔值")
    reversible = p.get("reversible_jig_tray", False)
    if not isinstance(reversible, bool) or (shared_tray and reversible):
        raise ValueError("共用托盘模式不正确")
    if shared_tray:
        return _shared_tray_params(p)
    if reversible:
        return _reversible_tray_params(p)
    result = _jig_component_params(p)
    placement = _board_placement(p)
    peer = _board_placement(p, "pcb_placement_peer")
    if placement is None:
        if peer is not None:
            raise ValueError("共用钢网时必须设置当前刷锡面的 PCB 位置")
        if p.get("jig_print_side") == "bottom" and not p.get("component_relief_enabled", False):
            return dict(result,
                        pcb_outline_points=[[x, -y] for x, y in p.get("pcb_outline_points", [])],
                        pcb_outline_holes=[[[x, -y] for x, y in ring] for ring in p.get("pcb_outline_holes", [])])
        return result
    result = dict(result)
    side = p.get("jig_print_side", "top")
    if side not in ("top", "bottom"):
        raise ValueError("刷锡面必须为 top 或 bottom")
    outline = p.get("pcb_outline_points", [])
    if len(outline) < 3:
        w, h = float(p["pcb_size_x"]) / 2, float(p["pcb_size_y"]) / 2
        outline = [[-w, -h], [w, -h], [w, h], [-w, h]]
    result["pcb_outline_points"] = _placed_board_ring(outline, side, placement)
    result["pcb_outline_holes"] = [_placed_board_ring(ring, side, placement)
                                    for ring in p.get("pcb_outline_holes", [])]
    if peer is not None:
        peer_side = "bottom" if side == "top" else "top"
        peer_outline = _placed_board_ring(outline, peer_side, peer)
        peer_slot, _ = _pcb_slot_poly(dict(p, pcb_outline_points=peer_outline))
        minx, miny, maxx, maxy = peer_slot.bounds
        result["_peer_slot_half_xy"] = (max(-minx, maxx), max(-miny, maxy))
    regions = []
    for region in result.get("component_relief_regions", []):
        region = dict(region)
        if region["shape"] == "polygon":
            region["points"] = [_place_xy(x, y, placement) for x, y in region["points"]]
        region["x"], region["y"] = _place_xy(region["x"], region["y"], placement)
        if placement[2] % 2 == 1:
            region["width"], region["height"] = region["height"], region["width"]
        regions.append(region)
    result["component_relief_regions"] = regions
    result["pcb_placed"] = True
    return result


def _shared_tray_params(p):
    """Normalize both pockets into one physical coordinate frame, top first."""
    side = p.get("jig_print_side", "top")
    if side not in ("top", "bottom"):
        raise ValueError("刷锡面必须为 top 或 bottom")
    active = p.get("pcb_placement")
    peer = p.get("pcb_placement_peer")
    if _board_placement(p) is None or _board_placement(p, "pcb_placement_peer") is None:
        raise ValueError("共用托盘需要先设置正反两面的 PCB 位置")
    active_flip = active.get("stencil_flipped", False)
    peer_flip = peer.get("stencil_flipped", False)
    if not isinstance(active_flip, bool) or not isinstance(peer_flip, bool):
        raise ValueError("钢网翻面开关必须为布尔值")
    if active_flip != peer_flip:
        raise ValueError("共用托盘需要正反两面使用钢网的同一朝向")

    active_relief = p.get("component_relief_regions", [])
    peer_relief = p.get("component_relief_regions_peer", [])
    if side == "bottom":
        active, peer = peer, active
        active_relief, peer_relief = peer_relief, active_relief
    # Reuse the one-pocket transform and relief/height rules, sharing the
    # same outline, clearances, and exterior fit for both slots.
    top = _jig_placed_params(dict(p, shared_stencil_tray=False, jig_print_side="top",
                                  pcb_placement=active, pcb_placement_peer=peer,
                                  component_relief_regions=active_relief))
    bottom = _jig_placed_params(dict(p, shared_stencil_tray=False, jig_print_side="bottom",
                                     pcb_placement=peer, pcb_placement_peer=active,
                                     component_relief_regions=peer_relief))
    top_slot, _ = _pcb_slot_poly(top)
    bottom_slot, _ = _pcb_slot_poly(bottom)
    if top_slot.distance(bottom_slot) < SHARED_SLOT_WALL - 1e-6:
        raise ValueError(f"正反面 PCB 槽重叠或间隔小于 {SHARED_SLOT_WALL:g} mm，请调整定位")
    # One tray must share a support datum, even when only one face needs deep relief.
    total_h = max(top["insert_height"], bottom["insert_height"])
    top["insert_height"] = bottom["insert_height"] = total_h
    top["_other_tray_pocket"] = bottom
    return top


def _reversible_tray_params(p):
    """One seating pocket for two orientations of a board and two separate sheets."""
    side = p.get("jig_print_side", "top")
    if side not in ("top", "bottom"):
        raise ValueError("刷锡面必须为 top 或 bottom")
    inputs = [(p.get("pcb_placement"), p.get("component_relief_regions", [])),
              (p.get("pcb_placement_peer"), p.get("component_relief_regions_peer", []))]
    if side == "bottom":
        inputs.reverse()
    faces = [_jig_placed_params(dict(p, reversible_jig_tray=False, jig_print_side=face,
                                   pcb_placement=placement, pcb_placement_peer=None,
                                   component_relief_regions=regions))
             for face, (placement, regions) in zip(("top", "bottom"), inputs)]
    slots = [_pcb_slot_poly(face)[0] for face in faces]
    common = slots[0].union(slots[1])
    if common.geom_type != "Polygon" or common.interiors or slots[0].intersection(slots[1]).area <= 1e-6:
        raise ValueError("正反两面的定位无法共用同一 PCB 槽，请调整对位或改用两套独立夹具")
    height = max(face["insert_height"] for face in faces)
    for face in faces:
        face["insert_height"] = height
    # An off-centre pose needs a common window measured from the frame centre.
    # A centred pair keeps the geometry of the original centred clamp.
    return dict(faces[0], _reversible_slot=common, _reversible_faces=faces,
                pcb_placed=any(face.get("pcb_placed", False) for face in faces),
                insert_height=height)


def _requested_eject_hole_diameter(requested):
    """Zero preserves legacy auto sizing; explicit values are diameters in mm."""
    if (isinstance(requested, bool) or not isinstance(requested, (int, float))
            or not math.isfinite(requested)
            or requested != 0 and not 4 <= requested <= 40):
        raise ValueError("底部顶出孔直径需为 4~40 mm，或设为 0 自动适配")
    return float(requested)


def _eject_hole_diameter(slot_poly, requested=0):
    """Resolve a manual diameter without changing saved automatic-size plans.

    Manual holes leave 2 mm on each side of the slot's short bounding-box edge.
    Irregular boards are clipped separately; this limit is not a support proof.
    """
    requested = _requested_eject_hole_diameter(requested)
    minx, miny, maxx, maxy = slot_poly.bounds
    slot_min = min(maxx - minx, maxy - miny)
    if requested:
        available = max(0.0, slot_min - 4.0)
        return min(requested, available) if available >= 4.0 else 0.0
    diameter = slot_min * 0.35
    if diameter < 12.0:
        diameter = 12.0 if slot_min >= 26.0 else 0.0
    diameter = min(diameter, 30.0)
    return diameter if diameter >= 8.0 else 0.0


def _eject_hole_geometry(slot_poly, eject_width, diameter=0):
    """Share the exact auto/manual footprint between support checks and cuts.

    eject_width remains the legacy on/off setting. A missing/zero diameter keeps
    the original adaptive sizing, including small-board omission.
    """
    diameter = _eject_hole_diameter(slot_poly, diameter)
    if eject_width <= 0 or diameter <= 0:
        return None
    center = slot_poly.centroid
    if not slot_poly.contains(center):
        center = slot_poly.representative_point()
    footprint = center.buffer(diameter / 2, resolution=16).intersection(slot_poly)
    # A concave arm can be tangent to the disk, returning a collection with
    # a real pocket plus isolated points/lines. Only areas can be extruded;
    # retain every polygon so preflight and the actual cut stay identical.
    def polygons(geometry):
        if geometry.geom_type == "Polygon":
            return [geometry] if not geometry.is_empty and geometry.area > 0 else []
        return [polygon for child in getattr(geometry, "geoms", [])
                for polygon in polygons(child)]

    areas = polygons(footprint)
    return shapely_union(areas) if areas else None


def _insert_pry_notches(p, slot_poly, platter_poly):
    """Return the exact (floor, footprints) shared by support checks and cuts.

    Notches normally reach below the PCB support plane, but a thick PCB or low
    platter can leave their floor above it. Only the former remove support.
    """
    total_h, pcb_t = p["insert_height"], p["pcb_thickness"]
    platter_h = min(p.get("base_height", 4.0), total_h - 1.0)
    plate_h = total_h - platter_h
    minx, miny, maxx, maxy = slot_poly.bounds
    floor_n = max(total_h - pcb_t - 0.8, plate_h + 0.8)
    notches = []
    sides = [
        s for s in (str(x).strip().lower() for x in p.get("pry_notch_sides", ["down"]))
        if s in ("down", "up", "left", "right")
    ]
    if sides:
        if floor_n < total_h - 0.5:
            margin = p.get("platter_margin", 5.0)
            overlap = min(2.5, margin)   # 探入槽内板下的深度
            scale = max(0.5, min(1.5, float(p.get("pry_notch_scale", 1.0))))

            def _edge_probe(s, u0, w):
                """该侧条带(u0±w/2)∩槽 的本地槽缘坐标;不相交返回 None"""
                if s in ("down", "up"):
                    bb = shapely_box(u0 - w / 2 - 0.5, miny, u0 + w / 2 + 0.5, maxy)
                else:
                    bb = shapely_box(minx, u0 - w / 2 - 0.5, maxx, u0 + w / 2 + 0.5)
                fp = bb.intersection(slot_poly)
                if fp.is_empty:
                    return None
                b = fp.bounds
                return {"down": b[1], "up": b[3], "right": b[2], "left": b[0]}[s]

            def _side_span(s):
                """(边中点 u, 边长 L)"""
                if s in ("down", "up"):
                    return (minx + maxx) / 2, maxx - minx
                return (miny + maxy) / 2, maxy - miny

            for side in sides:
                cu_n, L_n = _side_span(side)
                if L_n >= 20:
                    # 单缺口中心 = 边中点
                    edge = _edge_probe(side, cu_n, 12.0)
                    if edge is not None:
                        # 内缘(探入槽内)/外缘:深度只需满足手指抠取(伸出槽缘
                        # 约 10mm 即可),不必贯穿整个台阶 —— 钢网扩张后台阶宽
                        # 可达 50mm+,贯穿会把凸台切成大口子。
                        # 例外:台阶壁浅(10mm 够不着外缘)或切完只剩 <3mm 薄壁
                        # (尴尬残留)时,直接切穿实际外缘 0.5mm 保证切口干净
                        pb = platter_poly.bounds
                        reach = 10.0

                        def _clip(v_edge, v_cut, s):
                            """s=+1 外侧为增大方向(up/right),-1 为减小(down/left)"""
                            margin_eff = (v_cut - v_edge) * s  # 槽缘→凸台外缘距离
                            if margin_eff <= reach + 3.0:
                                return v_cut  # 壁浅或残留 <3mm → 切穿
                            return v_edge + s * reach  # 深台阶 → 10mm 浅缺口

                        if side == "down":
                            v_in = edge + overlap
                            v_out = _clip(edge, pb[1] - 0.5, -1)
                        elif side == "up":
                            v_in = edge - overlap
                            v_out = _clip(edge, pb[3] + 0.5, +1)
                        elif side == "right":
                            v_in = edge - overlap
                            v_out = _clip(edge, pb[2] + 0.5, +1)
                        else:
                            v_in = edge + overlap
                            v_out = _clip(edge, pb[0] - 0.5, -1)
                        run = abs(v_out - v_in)
                        # 自动基准 = 边长 15% 与槽-凸台深度(run×0.9)取大者
                        # (钢网扩张后凸台壁更深,窄缺口手指够不到板边),夹 12~24mm;
                        # 滑动条比例缩放,钳制边界随板边比例化(6%~50% 边长),
                        # 任何板子全滑程有效(绝对 mm 钳位会在小板上吃掉整段滑程)
                        auto_w = max(12.0, min(24.0, max(L_n * 0.15, run * 0.9)))
                        w_s = max(L_n * 0.06, min(min(30.0, L_n * 0.5), auto_w * scale))
                        w_l = w_s + 2.0 * min(4.0, run * 0.35)
                        # 约束收缩:缺口两端距槽角 ≥2mm
                        sc = min(1.0, (L_n / 2 - 2.0) / (w_l / 2))
                        if sc < 1.0:
                            w_s, w_l = w_s * sc, w_l * sc
                        if w_s >= 6.0:
                            if side in ("down", "up"):
                                pts = [(cu_n - w_l / 2, v_out), (cu_n + w_l / 2, v_out),
                                       (cu_n + w_s / 2, v_in), (cu_n - w_s / 2, v_in)]
                            else:
                                pts = [(v_out, cu_n - w_l / 2), (v_out, cu_n + w_l / 2),
                                       (v_in, cu_n + w_s / 2), (v_in, cu_n - w_s / 2)]
                            # 四角圆角过渡(先内缩再外扩,凸角变圆):
                            # r 随缺口尺寸自适应,上限 2mm(视觉柔和且不吞开口宽度)
                            r_f = min(2.0, w_s / 4, run / 4)
                            notch_poly = ShapelyPolygon(pts)
                            if r_f >= 0.5:
                                rounded = (
                                    notch_poly.buffer(-r_f, join_style=1)
                                    .buffer(r_f, join_style=1)
                                )
                                if not rounded.is_empty and rounded.geom_type == "Polygon":
                                    notch_poly = rounded
                            if not notch_poly.is_empty and notch_poly.geom_type == "Polygon":
                                notches.append(notch_poly)
    return floor_n, notches


def _insert_support_footprint(p, platter_poly):
    """Platter material reaching the PCB datum; None means the plate supports it.

    The platter is a polygonal prism with equal-distance top-edge chamfers,
    so a horizontal section is its mitred inward parallel offset. A PCB that
    reaches the lower plate must not be restricted by the platter outline.
    """
    platter_h = min(p.get("base_height", 4.0), p["insert_height"] - 1.0)
    pcb_t = p["pcb_thickness"]
    if pcb_t >= platter_h:
        return None
    # An over-height chamfer cannot be applied by chamfer_platter_top(); its
    # existing fallback preserves the straight-sided prism in that case.
    bevel = (INSERT_PLATTER_TOP_CHAMFER
             if platter_h > INSERT_PLATTER_TOP_CHAMFER and not p.get("_compact_stencil_frame") else 0.0)
    inset = max(0.0, bevel - pcb_t)
    return platter_poly.buffer(-inset, join_style=2) if inset > 0 else platter_poly


def _insert_board_holes(p):
    """The exact full-height board-cutout footprints used by the tray builder."""
    footprints = []
    clearance = p.get("pcb_pocket_clearance", 0)
    for ring in p.get("pcb_outline_holes", []):
        if len(ring) < 3:
            continue
        hole = ShapelyPolygon(ring)
        if not hole.is_valid:
            hole = hole.buffer(0)
        if hole.is_empty or hole.area < 0.01:
            continue
        if clearance > 0:
            hole = hole.buffer(clearance)
        # Retraced Gerber contours can repair into separate cutouts. Buffer
        # the complete repair first so clearance can still join nearby holes.
        holes = list(hole.geoms) if hole.geom_type == "MultiPolygon" else [hole]
        for component in holes:
            # Match the existing extrusion contract: its wire is the exterior.
            footprints.append(ShapelyPolygon(component.exterior.coords))
    return footprints


def _validate_insert_connectivity(p, eject_hole=None, through_relief=None, extra_cuts=()):
    """Reject detached tray pieces using only the actual through-cut footprints.

    Board cutouts and the eject hole can close a ring without any through
    relief. Blind pockets and takeout notches retain material below their
    floors, so they cannot disconnect the bottom plate and are excluded here.
    """
    cuts = _insert_board_holes(p)
    if eject_hole is not None:
        cuts.append(eject_hole)
    if through_relief is not None:
        cuts.append(through_relief)
    cuts.extend(extra_cuts)
    if not cuts:
        return
    jig = p["jig_size"]
    platter_h = min(p.get("base_height", 4.0), p["insert_height"] - 1.0)
    plate_h = p["insert_height"] - platter_h
    radius = min(p.get("outer_corner_radius", 5.0), jig / 2 - 0.5, plate_h)
    outer = rounded_rect_poly(-jig / 2, -jig / 2, jig / 2, jig / 2, radius)
    remaining = outer.difference(shapely_union(cuts))

    def polygons(geometry):
        if geometry.geom_type == "Polygon":
            return [geometry] if not geometry.is_empty and geometry.area > 1e-8 else []
        return [polygon for child in getattr(geometry, "geoms", [])
                for polygon in polygons(child)]

    if len(polygons(remaining)) != 1:
        raise ValueError("板内孔、顶出孔或贯穿避空区域合围后会切断托盘底板并留下悬空部分，请关闭对应开孔或调整避空区域")


def _area_polygons(geometry):
    """Keep only polygonal area after touching or clipping geometries."""
    if geometry.geom_type == "Polygon":
        return [geometry] if not geometry.is_empty else []
    return [poly for child in getattr(geometry, "geoms", []) for poly in _area_polygons(child)]


def _validate_overhang_locating_wall(p, board, slot_poly, overhang, footprint, existing_cuts):
    """Keep opposing walls and reject newly possible shifts of the seated PCB."""
    if overhang.difference(slot_poly).area <= 1e-6:
        return  # The PCB clearance already makes room without cutting a wall.
    openings = shapely_union(existing_cuts)
    before, after = [0.0] * 4, [0.0] * 4
    for slot in _area_polygons(slot_poly):
        ring = list(slot.exterior.coords)
        for start, end in zip(ring, ring[1:]):
            segment = ShapelyLineString([start, end])
            if segment.length <= 1e-8:
                continue
            dx, dy = end[0] - start[0], end[1] - start[1]
            wall = segment if footprint is None else segment.intersection(footprint)
            wall = wall.difference(openings)
            kept = wall.difference(overhang)
            # Project remaining wall onto each outward direction. The ring's
            # winding only swaps the opposite directions, which are both tested.
            for axis, projection in enumerate((dx, -dx, dy, -dy)):
                if projection > 0:
                    before[axis] += wall.length / segment.length * projection
                    after[axis] += kept.length / segment.length * projection
    if any(kept < min(length, SHARED_SLOT_WALL) - 1e-6 for kept, length in zip(after, before)):
        raise ValueError("跨板边避空会切掉 PCB 的定位壁，请缩小避空范围")
    # A rounded corner can project onto both axes without blocking the PCB
    # from sliding out through a full-width notch. Probe the whole occupied
    # board just beyond normal fitting clearance; compare against the opening
    # before this cut so it does not reject an existing tray allowance.
    original_opening = slot_poly.union(openings).buffer(1e-6)
    cut_opening = original_opening.union(overhang.buffer(1e-6))
    distance = max(0.0, p.get("pcb_pocket_clearance", 0)) + 0.1
    for step in range(8):
        angle = step * math.pi / 4
        moved = shapely_translate(board, distance * math.cos(angle), distance * math.sin(angle))
        if footprint is not None:
            moved = moved.intersection(footprint)
        if cut_opening.covers(moved) and not original_opening.covers(moved):
            raise ValueError("跨板边避空后 PCB 会沿开口滑动，请缩小避空范围")


def _component_relief_layout(p, eject_hole=None, pry_notches=None, tray_geometry=None):
    """Union pockets and split their floor depths, retaining PCB support.

    Ordinary pockets are clipped to PCB material. An explicit overhang keeps
    its complete footprint to make room for a component outside the board.
    The caller works in the final printing orientation and tray position.
    """
    regions = p.get("component_relief_regions", []) if p.get("component_relief_enabled", False) else []
    if not regions and tray_geometry is None:
        return None, []
    outline = p.get("pcb_outline_points", [])
    shell = (ShapelyPolygon(outline) if len(outline) >= 3 else
             shapely_box(-p["pcb_size_x"] / 2, -p["pcb_size_y"] / 2,
                         p["pcb_size_x"] / 2, p["pcb_size_y"] / 2))
    if not shell.is_valid:
        shell = shell.buffer(0)
    board = shell
    holes = []
    for ring in p.get("pcb_outline_holes", []):
        if len(ring) >= 3:
            hole = ShapelyPolygon(ring)
            holes.append(hole if hole.is_valid else hole.buffer(0))
    if holes:
        board = board.difference(shapely_union(holes))
    if board.is_empty or board.area < 1e-6:
        raise ValueError("PCB 可承托区域为空")

    pockets = []
    overhangs = []
    pockets_by_depth = {}
    for region in regions:
        complete = _component_relief_region_polygon(region)
        # A concave board can leave isolated lines when a box touches one of
        # its arms. Keep only polygonal area for the ordinary cut and check
        # that every region still overlaps actual PCB material.
        pocket = shapely_union(_area_polygons(complete.intersection(board)))
        if pocket.is_empty or pocket.area < 1e-6:
            raise ValueError("避空区域必须与 PCB 的实体区域相交")
        if region.get("overhang", False):
            if complete.difference(shell).area <= 1e-6:
                raise ValueError("跨板边避空需要同时覆盖 PCB 板内和外轮廓之外")
            pocket = complete
            overhangs.append(pocket)
        pockets.append(pocket)
        depth = None if region.get("through", False) else region.get("depth", p["component_relief_depth"])
        pockets_by_depth.setdefault(depth, []).append(pocket)
    relief = shapely_union(pockets)
    support = board.difference(relief)
    if support.area < max(1e-4, board.area * 1e-5):
        raise ValueError("避空区域覆盖了整块 PCB，请保留无元件区域承托板子")
    # Rounded corners and top bevels can remove the last nominal board-edge
    # support. Count only the platter material reaching the actual PCB datum.
    if tray_geometry is None:
        support_params = dict(p)
        slot_poly, platter_poly, window_poly, _ = get_polys(support_params)
    else:
        support_params = p
        slot_poly, platter_poly, window_poly = tray_geometry
    overhang = shapely_union(overhangs) if overhangs else None
    if overhang is not None:
        # Use the narrow part of the actual B window, not its bevel or bbox.
        if not window_poly.buffer(1e-6).covers(overhang):
            raise ValueError("跨板边避空超出了 B 面底座窗口，请调整避空范围、PCB 位置或凸台宽度")
        jig = p["jig_size"]
        r_post = p.get("corner_screw_d", 5.0) / 2 + 2.0
        if any(overhang.distance(ShapelyPoint(x, y)) < r_post - 1e-6
               for x, y in corner_screw_positions(window_poly, jig, support_params)):
            raise ValueError("跨板边避空碰到了托盘定位柱，请调整避空范围或 PCB 位置")
    support_footprint = _insert_support_footprint(support_params, platter_poly)
    if support_footprint is not None:
        support = support.intersection(support_footprint)
    if support.area < max(1e-4, board.area * 1e-5):
        raise ValueError("避空区域与凸台圆角、倒角合并后没有可承托区域，请缩小避空区域或增加凸台台阶宽")
    # A retained island must also survive existing through cuts. Relief pockets
    # may connect to the eject hole, but their combination cannot erase all of
    # the bare-board support surface. Match the cutout clearance used below.
    board_holes = _insert_board_holes(p) if holes else []
    if board_holes:
        support = support.difference(shapely_union(board_holes))
    if eject_hole is not None:
        support = support.difference(eject_hole)
    if pry_notches is None:
        pry_notches = _insert_pry_notches(support_params, slot_poly, platter_poly)
    notch_floor, notch_polys = pry_notches
    support_z = p["insert_height"] - p["pcb_thickness"]
    if notch_polys and notch_floor < support_z - 1e-6:
        support = support.difference(shapely_union(notch_polys))
    if support.area < max(1e-4, board.area * 1e-5):
        raise ValueError("避空区域与顶出孔、板内孔或取放缺口合并后没有可承托区域，请缩小避空区域或关闭对应开孔")
    if overhang is not None:
        if support.buffer(-SHARED_SLOT_WALL / 2 + 1e-6).is_empty:
            raise ValueError(f"跨板边避空后承托太窄，请保留至少 {SHARED_SLOT_WALL:g} mm 宽的承托区域")
        existing_wall_cuts = list(board_holes)
        if notch_floor <= support_z + 1e-6:
            existing_wall_cuts.extend(notch_polys)
        if eject_hole is not None:
            existing_wall_cuts.append(eject_hole)
        _validate_overhang_locating_wall(p, board, slot_poly, overhang, support_footprint, existing_wall_cuts)
    through_footprint = pockets_by_depth.get(None)
    if through_footprint:
        _validate_insert_connectivity(p, eject_hole, shapely_union(through_footprint))
    return (relief if pockets else None), _relief_cut_layers(pockets_by_depth)


def _relief_cut_layers(pockets_by_depth):
    # Tools with different floors must not overlap: an OCC compound of
    # intersecting prisms can leave internal faces. Through cuts take priority,
    # then give each remaining XY area only to its deepest blind pocket.
    layers = []
    covered = None
    order = ([None] if None in pockets_by_depth else []) + sorted(
        [depth for depth in pockets_by_depth if depth is not None], reverse=True)
    for depth in order:
        footprint = shapely_union(pockets_by_depth[depth])
        exposed = footprint if covered is None else footprint.difference(covered)
        exposed = shapely_union(_area_polygons(exposed))
        if not exposed.is_empty and exposed.area >= 1e-6:
            layers.append((depth, exposed))
        covered = footprint if covered is None else covered.union(footprint)
    return layers


def _component_relief_geometry(p, eject_hole=None, pry_notches=None):
    """The complete footprint used by support checks, independent of depths."""
    return _component_relief_layout(p, eject_hole, pry_notches)[0]


def _has_overhang(p):
    return p.get("component_relief_enabled", False) and any(
        region.get("overhang", False) for region in p.get("component_relief_regions", ()))


def _reversible_pocket_layout(p, slot, platter, window):
    faces = p["_reversible_faces"]
    slots = [_pcb_slot_poly(face)[0] for face in faces]
    eject = _eject_hole_geometry(slot, p.get("eject_slot_width", 22.0), p.get("eject_hole_diameter", 0))
    notches = _insert_pry_notches(p, slot, platter)
    holes = [hole for face in faces for hole in _insert_board_holes(face)]
    pockets_by_depth = {}
    exterior_cuts = []
    overhang = False
    for face in faces:
        relief, layers = _component_relief_layout(face, eject, notches, tray_geometry=(slot, platter, window))
        for depth, pocket in layers:
            pockets_by_depth.setdefault(depth, []).append(pocket)
        if _has_overhang(face):
            overhang = True
            exterior_cuts.append(relief.difference(slot))
    layers = _relief_cut_layers(pockets_by_depth)
    through = [pocket for depth, pocket in layers if depth is None]
    _validate_insert_connectivity(p, eject, extra_cuts=[*holes, *through])

    datum = p["insert_height"] - p["pcb_thickness"]
    footprint = _insert_support_footprint(p, platter)
    obstacles = [*holes, *(pocket for _, pocket in layers)]
    wall_openings = [*holes, *exterior_cuts]
    if eject is not None:
        obstacles.append(eject)
        wall_openings.append(eject)
    if notches[0] < datum - 1e-6:
        obstacles.extend(notches[1])
    if notches[0] <= datum + 1e-6:
        wall_openings.extend(notches[1])
    all_cuts = shapely_union(obstacles)
    extra_openings = shapely_union(wall_openings)
    common_opening = slot.union(extra_openings).buffer(1e-6)
    clearance = p["pcb_pocket_clearance"]
    for face, original_slot in zip(faces, slots):
        outline = face.get("pcb_outline_points", [])
        shell = (ShapelyPolygon(outline).buffer(0) if len(outline) >= 3 else
                 shapely_box(-p["pcb_size_x"] / 2, -p["pcb_size_y"] / 2, p["pcb_size_x"] / 2, p["pcb_size_y"] / 2))
        voids = [ShapelyPolygon(ring).buffer(0) for ring in face.get("pcb_outline_holes", []) if len(ring) >= 3]
        # Check support in each seating orientation after applying every floor cut.
        support = shell.difference(shapely_union(voids)).difference(all_cuts)
        if footprint is not None:
            support = support.intersection(footprint)
        if support.buffer(-SHARED_SLOT_WALL / 2 + 1e-6).is_empty:
            raise ValueError("共用托盘在其中一面没有足够的 PCB 承托，请调整开孔或改用两套独立夹具")
        original_opening = original_slot.buffer(1e-6)
        if common_opening.equals(original_opening):
            continue
        # Probe in-plane play beyond the intended manufacturing clearance.
        # Use the whole board silhouette, including its nonrectangular edges.
        distance = max(0.0, clearance) + 0.1
        def permits_new_motion(moved):
            return common_opening.covers(moved) and not original_opening.covers(moved)

        min_x, min_y, max_x, max_y = shell.bounds
        radius = math.hypot(max_x - min_x, max_y - min_y) / 2
        angle_limit = math.degrees(math.atan2(distance, radius))
        if any(permits_new_motion(shapely_rotate(shell, angle)) for angle in (-angle_limit, angle_limit)):
            raise ValueError("合并槽让 PCB 在其中一面可以转动，请调整定位或改用两套独立夹具")
        for i in range(32):
            angle = i * math.tau / 32
            moved = shapely_translate(shell, distance * math.cos(angle), distance * math.sin(angle))
            if permits_new_motion(moved):
                raise ValueError("合并槽让 PCB 在其中一面可以滑动，请调整定位或改用两套独立夹具")
    return slot, holes, eject, notches, layers, overhang


def _tray_pocket_layouts(p, slot_poly, platter_poly, window_poly):
    """The exact pocket cut footprints shared by preflight and CAD."""
    if "_reversible_faces" in p:
        return [_reversible_pocket_layout(p, slot_poly, platter_poly, window_poly)]
    other = p.get("_other_tray_pocket")
    eject_d = p.get("eject_hole_diameter", 0)
    eject_w = p.get("eject_slot_width", 22.0)
    if other is None:
        eject = _eject_hole_geometry(slot_poly, eject_w, eject_d)
        notches = _insert_pry_notches(p, slot_poly, platter_poly)
        _validate_insert_connectivity(p, eject)
        # Preserve the unplaced/disabled case: there is no relief support check
        # to add to the existing tray checks until a relief plan is in use.
        layers = []
        if p.get("component_relief_enabled", False) and p.get("component_relief_regions"):
            _, layers = _component_relief_layout(p, eject, notches,
                                                 tray_geometry=(slot_poly, platter_poly, window_poly))
        return [(slot_poly, _insert_board_holes(p), eject, notches, layers, _has_overhang(p))]

    other_slot, _ = _pcb_slot_poly(other)
    cuts = []
    for pocket, slot, neighbour in ((p, slot_poly, other_slot), (other, other_slot, slot_poly)):
        pocket = dict(pocket, platter_margin=p["platter_margin"],
                      _compact_stencil_frame=p.get("_compact_stencil_frame", False))
        eject = _eject_hole_geometry(slot, eject_w, eject_d)
        notch_floor, notches = _insert_pry_notches(pocket, slot, platter_poly)
        neighbour_guard = neighbour.buffer(SHARED_SLOT_WALL, join_style=2)
        # Keep a locating wall regardless of which side's notch is generated.
        notches = [notch for notch in notches if not notch.intersects(neighbour_guard)]
        board_holes = _insert_board_holes(pocket)
        if any(hole.intersects(neighbour_guard) for hole in board_holes):
            raise ValueError("板内孔穿入另一面的 PCB 槽或定位壁，请调整两个槽的位置")
        cuts.append((pocket, slot, board_holes, eject, notch_floor, notches))

    # Even short notches that individually miss the other slot can meet each
    # other. Suppress both inward cuts in that case, preserving the bridge.
    opposing = [{i for i, notch in enumerate(cuts[face][-1])
                 if any(notch.distance(peer) < SHARED_SLOT_WALL - 1e-6 for peer in cuts[1 - face][-1])}
                for face in range(2)]
    layouts = []
    through_cuts = []
    extensions = []
    for face, (pocket, slot, holes, eject, notch_floor, notches) in enumerate(cuts):
        notches = notch_floor, [n for i, n in enumerate(notches) if i not in opposing[face]]
        relief, layers = _component_relief_layout(pocket, eject, notches,
                                                 tray_geometry=(slot, platter_poly, window_poly))
        overhang = _has_overhang(pocket)
        layouts.append((slot, holes, eject, notches, layers, overhang))
        extensions.append(relief.difference(slot) if overhang else None)
        through_cuts.extend(holes)
        if eject is not None:
            through_cuts.append(eject)
        through_cuts.extend(footprint for depth, footprint in layers if depth is None)
    for face, extension in enumerate(extensions):
        if extension is None or extension.is_empty:
            continue
        neighbour, holes, _, (_, notches), _, _ = layouts[1 - face]
        peer_extension = extensions[1 - face]
        protected = [neighbour, *holes, *notches]
        if peer_extension is not None and not peer_extension.is_empty:
            protected.append(peer_extension)
        if any(extension.distance(shape) < SHARED_SLOT_WALL - 1e-6 for shape in protected):
            raise ValueError("跨板边避空离另一面的 PCB 槽、避空或取放缺口太近，请保留两槽之间的定位壁")
    _validate_insert_connectivity(p, extra_cuts=through_cuts)
    return layouts


def validate_component_relief(p):
    """Run the manufacturing support checks without constructing CAD solids.

    User-correctable geometry errors are data, not worker/protocol failures.
    The normalized copy also isolates get_polys' derived-field writes.
    """
    try:
        _requested_eject_hole_diameter(p.get("eject_hole_diameter", 0))
        normalized = dict(_jig_placed_params(p))
        slot_poly, platter_poly, window_poly, _ = get_polys(normalized)
        _tray_pocket_layouts(normalized, slot_poly, platter_poly, window_poly)
        return {"valid": True}
    except (ValueError, ShapelyError) as error:
        return {"valid": False, "error": str(error)}


def _component_relief_region_polygon(region):
    """Exact 2D footprint in the input region's coordinate system."""
    if region["shape"] == "polygon":
        return ShapelyPolygon(region["points"])
    x, y = region["x"], region["y"]
    hx, hy = region["width"] / 2, region["height"] / 2
    return (ShapelyPoint(x, y).buffer(hx, resolution=24)
            if region["shape"] == "circle" else
            shapely_box(x - hx, y - hy, x + hx, y + hy))


def _relief_cut_key(region):
    return (region.get("through", False), region.get("overhang", False), region["depth"])


def _merge_selected_relief_boxes(entries, original):
    """Enclose each compatible selection in one rectangle, including its gaps.

    Region dimensions already include any automatic proposal allowance. Bounds
    come from the actual geometry (not stale polygon x/y/width/height metadata),
    so neither PCB-slot clearance nor the legacy merge gap is applied again.
    Singletons keep their original saved fields exactly.
    """
    groups = {}
    for entry in entries:
        region = entry["region"]
        groups.setdefault(_relief_cut_key(region), []).append(entry)
    merged = []
    for group in groups.values():
        if len(group) == 1:
            entry = group[0]
            merged.append({"order": entry["order"], "region": original[entry["order"]]})
            continue
        bounds = [entry["geometry"].bounds for entry in group]
        minx, miny = min(box[0] for box in bounds), min(box[1] for box in bounds)
        maxx, maxy = max(box[2] for box in bounds), max(box[3] for box in bounds)
        first = group[0]
        region = dict(id=first["region"]["id"], shape="rect", x=(minx + maxx) / 2,
                      y=(miny + maxy) / 2, width=maxx - minx, height=maxy - miny,
                      depth=first["region"]["depth"])
        for flag in ("through", "overhang"):
            if first["region"].get(flag, False):
                region[flag] = True
        merged.append({"order": first["order"], "region": region})
    return merged


def _merge_relief_group(entries, gap, protected_islands):
    """Close short gaps without shrinking any source pocket or filling islands.

    A local group is indivisible: if its exact exterior cannot be represented
    by the existing simple-polygon contract, keep every source region instead.
    """
    footprint = shapely_union([entry["geometry"] for entry in entries])
    polygons = ([footprint] if footprint.geom_type == "Polygon" else
                list(getattr(footprint, "geoms", [])))
    if any(getattr(polygon, "interiors", ()) for polygon in polygons):
        return None  # an existing support island must never become a pocket
    merged = footprint
    if gap > 0 and footprint.geom_type != "Polygon":
        radius = gap / 2
        # Mitred closing preserves straight component edges and avoids adding
        # hundreds of decorative arc vertices to automatically found boxes.
        closed = footprint.buffer(radius, resolution=4, join_style=2).buffer(
            -radius, resolution=4, join_style=2)
        merged = footprint.union(closed)
    if (merged.geom_type != "Polygon" or not merged.is_valid
            or merged.interiors or merged.area <= 1e-6):
        return None
    if (not protected_islands.is_empty
            and merged.intersection(protected_islands).area > 1e-8):
        return None
    # Remove exactly collinear vertices only. Lossy simplification can reduce
    # the original clearance or cut away the PCB support we promised to keep.
    merged = merged.simplify(0, preserve_topology=True)
    points = [[float(x), float(y)] for x, y in merged.exterior.coords[:-1]]
    if (not 3 <= len(points) <= MAX_COMPONENT_RELIEF_POLYGON_POINTS
            or any(abs(value) > 600 for point in points for value in point)
            or any(math.dist(start, end) <= 1e-6 for start, end in
                   zip(points, points[1:] + points[:1]))
            or footprint.difference(merged).area > 1e-8):
        return None
    minx, miny, maxx, maxy = merged.bounds
    region = dict(id=entries[0]["region"]["id"], shape="polygon",
                  x=(minx + maxx) / 2, y=(miny + maxy) / 2,
                  width=maxx - minx, height=maxy - miny,
                  points=points, depth=entries[0]["region"]["depth"])
    for flag in ("through", "overhang"):
        if entries[0]["region"].get(flag, False):
            region[flag] = True
    return {"region": region, "geometry": merged, "unchanged": False,
            "order": min(entry["order"] for entry in entries),
            "lineage": frozenset().union(*(entry["lineage"] for entry in entries))}


def _merge_relief_subgroups(entries, gap, protected_islands, failed_pairs):
    """Keep a closing ring as several simple polygons instead of skipping it.

    Start with the cheapest complete union. When a group has a support island
    or a complex exterior, merge representable pairs in stable nearest order;
    the last pair that would close/fill an island remains separate.
    """
    def attempt(sources):
        try:
            return _merge_relief_group(sources, gap, protected_islands)
        except ShapelyError:
            return None

    merged = attempt(entries)
    if merged is not None:
        return [merged]
    pending = list(entries)
    while len(pending) > 1:
        pairs = []
        for left, first in enumerate(pending):
            for right in range(left + 1, len(pending)):
                second = pending[right]
                key = (first["lineage"], second["lineage"])
                if key in failed_pairs:
                    continue
                distance = first["geometry"].distance(second["geometry"])
                if distance <= gap + 1e-9:
                    pairs.append((distance, first["order"], second["order"], left, right, key))
        for _, _, _, left, right, key in sorted(pairs):
            merged = attempt([pending[left], pending[right]])
            if merged is None:
                failed_pairs.add(key)
                continue
            pending = sorted([entry for index, entry in enumerate(pending)
                              if index not in (left, right)] + [merged],
                             key=lambda entry: entry["order"])
            break
        else:
            break
    return pending


def merge_component_relief(p, gap=1.0, selected_ids=None):
    """Merge pockets of matching cutting modes using 2D work.

    Returned regions always remain in imported top-view coordinates, including
    bottom-face plans. Merged regions save an explicit depth so changing the
    default for new pockets cannot change these cuts. Both through and blind
    regions are grouped by effective depth so toggling through off restores the
    original blind-pocket setting. An explicit selection limits merging to
    those IDs; unselected regions and incompatible singletons keep their saved
    fields while still participating in whole-plan support validation. An
    explicit selection becomes one enclosing rectangle per compatible group,
    regardless of distance, with the entire intervening area also removed.
    Calls without selected IDs keep the legacy neighbouring-pocket gap limit.
    """
    original = copy.deepcopy(p.get("component_relief_regions", []))
    try:
        if (isinstance(gap, bool) or not isinstance(gap, (int, float))
                or not math.isfinite(gap) or not 0 <= gap <= 5):
            raise ValueError("合并间距必须在 0~5 mm 之间")
        # Validate the requested side before making a canonical, unmirrored
        # copy. Enabling only this temporary copy also normalizes saved plans
        # whose feature switch happens to be off.
        _jig_component_params(p)
        if p.get("jig_print_side", "top") not in ("top", "bottom"):
            raise ValueError("刷锡面必须为 top 或 bottom")
        canonical = _jig_component_params(dict(
            p, component_relief_enabled=True, jig_print_side="top"))
        canonical_regions = canonical["component_relief_regions"]
        if selected_ids is not None:
            if (not isinstance(selected_ids, list)
                    or any(not isinstance(identity, str) for identity in selected_ids)
                    or len(set(selected_ids)) != len(selected_ids)):
                raise ValueError("请选择不重复的有效避空区域")
            known_ids = {region["id"] for region in canonical_regions}
            if any(identity not in known_ids for identity in selected_ids):
                raise ValueError("所选避空区域已不存在，请重新选择")
            selected = set(selected_ids)
        else:
            selected = {region["id"] for region in canonical_regions}
            original = canonical_regions
        all_entries = [{"region": region, "geometry": _component_relief_region_polygon(region),
                    "unchanged": True, "order": index, "lineage": frozenset([index])}
                   for index, region in enumerate(canonical_regions)]
        entries = [entry for entry in all_entries if entry["region"]["id"] in selected]
        untouched = [{**entry, "region": original[entry["order"]]}
                     for entry in all_entries if entry["region"]["id"] not in selected]
        skipped = 0
        if selected_ids is not None:
            # The selected rectangle intentionally includes any previously
            # blank inner area. Validate the complete result below; never fall
            # back to bridges or smaller subgroups if that full box is unsafe.
            entries = _merge_selected_relief_boxes(entries, original)
        else:
            initial_union = shapely_union([entry["geometry"] for entry in all_entries])
            polygons = ([initial_union] if initial_union.geom_type == "Polygon" else
                        list(getattr(initial_union, "geoms", [])))
            # Legacy exact-outline merging must preserve local support islands.
            protected_islands = shapely_union([
                ShapelyPolygon(ring) for polygon in polygons
                for ring in getattr(polygon, "interiors", ())])
            failed_pairs = set()
        # Closing a group can bring it close to a third pocket. Stabilize here
        # so another click never expands/merges the result a second time. Each
        # successful pass reduces the count; singleton regions never swell.
        while selected_ids is None:
            remaining = set(range(len(entries)))
            next_entries = []
            changed = False
            skipped = 0
            while remaining:
                start = min(remaining)
                remaining.remove(start)
                group = [start]
                for index in group:
                    cut_key = _relief_cut_key(entries[index]["region"])
                    neighbours = [other for other in sorted(remaining)
                                  if cut_key == _relief_cut_key(entries[other]["region"])
                                  and entries[index]["geometry"].distance(entries[other]["geometry"]) <= gap + 1e-9]
                    remaining.difference_update(neighbours)
                    group.extend(neighbours)
                sources = [entries[index] for index in group]
                if len(sources) == 1:
                    next_entries.extend(sources)
                    continue
                merged = _merge_relief_subgroups(sources, gap, protected_islands, failed_pairs)
                next_entries.extend(merged)
                if len(merged) < len(sources):
                    changed = True
                if len(merged) > 1:
                    skipped += sum(entry["unchanged"] for entry in merged)
            entries = sorted(next_entries, key=lambda entry: entry["order"])
            if not changed:
                break
        regions = [entry["region"] for entry in sorted(entries + untouched,
                                                       key=lambda entry: entry["order"])]
        validation = validate_component_relief(dict(
            p, component_relief_enabled=True, component_relief_regions=regions))
        if not validation["valid"]:
            return {"valid": False, "regions": original, "merged": 0, "skipped": 0,
                    "error": validation["error"]}
        return {"valid": True, "regions": regions,
                "merged": len(original) - len(regions), "skipped": skipped}
    except (ValueError, ShapelyError) as error:
        return {"valid": False, "regions": original, "merged": 0,
                "skipped": 0, "error": str(error)}


def build_insert(p):
    """PCB 托盘:底板 + 凸台(PCB 齐平槽)+ 梯形取放缺口 + 底部圆形顶出孔 + 4 角 boss + 内孔挖穿"""
    p = _jig_placed_params(p)
    jig = p["jig_size"]
    total_h = p["insert_height"]
    # 凸台高度 ≡ 底座板厚(不接受独立的 platter_height):
    # 反向装配时凸台套进 B 面底座窗口;高度与底座板厚相等,使 PCB B 面
    # 与底座顶面齐平,钢网才能零间隙平贴在板子和底座顶面上
    platter_h = min(p.get("base_height", 4.0), total_h - 1.0)
    plate_h = total_h - platter_h
    pcb_t = p["pcb_thickness"]
    r_out = p.get("outer_corner_radius", 5.0)
    corner_d = p.get("corner_screw_d", 5.0)

    slot_poly, platter_poly, window_poly, _ = get_polys(p)
    pockets = _tray_pocket_layouts(p, slot_poly, platter_poly, window_poly)

    # 1. 底板(z: 0..plate_h)
    plate = rounded_square_solid(jig, plate_h, r_out)

    # 2. 凸台(z: plate_h..total_h):先在原位倒顶角再落位
    #    (落位后过滤 z=platter_h 会命中底缘,倒错方向)
    platter = poly_solid(platter_poly.exterior.coords, platter_h)
    if not p.get("_compact_stencil_frame"):
        platter = chamfer_platter_top(platter, platter_h, INSERT_PLATTER_TOP_CHAMFER)
    platter = platter.moved(bd.Location((0, 0, plate_h)))
    part = plate + platter

    for slot_poly, board_holes, eject_hole, pry_notches, relief_layers, overhang in pockets:
        # 3. PCB 槽:凸台顶面往下 pcb_t(PCB 与凸台顶齐平)
        slot = poly_solid(slot_poly.exterior.coords, pcb_t + 0.05)
        slot = slot.moved(bd.Location((0, 0, total_h - pcb_t)))
        part = part - slot

        # Blind floors are measured from the PCB datum and keep at least
        # 1.2 mm of tray. Raise the tools for an overhang to the tray top so
        # the part can be lowered through the locating wall. Over the board,
        # that extra tool height is already inside the open PCB slot.
        if relief_layers:
            tools = []
            for depth, footprint in relief_layers:
                floor_z = -0.1 if depth is None else total_h - pcb_t - depth
                cut_height = total_h + 0.2 if depth is None else depth + 0.05 + (pcb_t if overhang else 0)
                tools.extend(_ocp_prisms([footprint], floor_z, cut_height))
            # These pockets meet an existing slot and can cross its side boundaries;
            # unlike the coplanar stencil apertures they are not a GlueShift case.
            builder = BRep_Builder()
            comp = TopoDS_Compound()
            builder.MakeCompound(comp)
            for tool in tools:
                builder.Add(comp, tool)
            part = part - bd.Compound(comp)

        # 4. 板内孔挖穿(从凸台顶到托盘底)
        part = _cut_all(part, [
            solid.moved(bd.Location((0, 0, -0.1))) for hp in board_holes
            if (solid := poly_solid(hp.exterior.coords, total_h + 0.2)) is not None
        ])

        # 5. 底部圆形顶出孔:托盘底面 → PCB 槽底的竖直圆孔(从下方把 PCB 顶出)。
        #    新参数 eject_hole_diameter > 0 时使用手动孔径，并按短边留出 2mm 余量;
        #    省略或 0 时保持原来的自动直径(各种边界条件):
        #      d = 槽最小边 × 0.35,封顶 30mm(大板无需更大)
        #      d < 12mm(指尖下限)时:槽最小边 ≥ 26mm 仍开 12mm 最小圆,否则取消
        #      (板实在太小 → 槽底承托不足,不开孔,取板走取放缺口)
        #    footprint 与槽形状求交:圆越界部分自动裁掉,凸台/端墙完全不动
        if eject_hole is not None:
            ch_polys = (
                list(eject_hole.geoms) if eject_hole.geom_type == "MultiPolygon"
                else [eject_hole]
            )
            part = _cut_all(part, [
                solid for fp in ch_polys
                if (solid := poly_solid(fp.exterior.coords, total_h - pcb_t + 0.1)) is not None
            ])

        # 5.5 The same rounded takeout-notch footprints were used by preflight.
        floor_n, notch_polys = pry_notches
        part = _cut_all(part, [
            solid.moved(bd.Location((0, 0, floor_n))) for notch_poly in notch_polys
            if (solid := poly_solid(notch_poly.exterior.coords, total_h - floor_n)) is not None
        ])

    # 6. 4 角定位柱(与托盘一体,空心管结构,免螺丝):
    #    外 Ø9 / 内 Ø5(壁厚 2mm),贯穿托盘全高并向上伸出 cover_h,
    #    穿过 base / cover 对应角孔后露出 —— 钢网夹紧组件落到 PCB 托盘时
    #    由柱/孔配合定位;空心减材料,柱壁微量弹性也吸收装配应力;
    #    托盘作为最下层 PCB 承托件(柱不向下伸),除这 4 个柱外无任何螺丝孔,
    #    周圈夹紧螺丝只在 cover/base 上,不贯穿托盘
    cover_h = p["top_cover_height"]
    post_h = total_h + cover_h
    r_post = corner_d / 2 + 2.0  # Ø9 柱
    r_bore = corner_d / 2        # Ø5 内孔,壁厚 2mm
    post_positions = corner_screw_positions(window_poly, jig, p)
    if post_positions:
        part = part + _cylinders_at(post_positions, r_post, post_h, post_h / 2)
        part = _cut_all(part, _cylinders_at(post_positions, r_bore, post_h + 0.2, post_h / 2))

    shared = p.get("_other_tray_pocket") is not None
    if (shared or "_reversible_faces" in p or _has_overhang(p)) and (len(part.solids()) != 1 or not part.is_valid):
        label = "双槽托盘" if shared else "托盘"
        raise ValueError(f"{label}没有形成完整实体，请调整 PCB 位置、避空、顶出孔或取放缺口")
    return part


def build_cover(p):
    """A 面顶盖:45° 全高倒角印刷窗口(压钢网边缘,钢网夹在盖板与凸台顶面之间)
    + 4 角定位柱过孔 + 周圈夹紧螺丝过孔"""
    p = _jig_placed_params(p)
    jig = p["jig_size"]
    cover_h = p["top_cover_height"]
    r_out = p.get("outer_corner_radius", 5.0)
    peri_d, _nut_across, _nut_h = peri_screw_params(p)
    spacing = p["screw_spacing"]

    _slot, _platter, window_poly, _shaped = get_polys(p)

    # 1. 平板 + 45° 倒角印刷窗口(锥形切割体,替代"直挖+chamfer"):
    #    - 下开口 = window_poly(与 base 同口,叠合孔口重合)
    #    - 顶开口 = 窗口直边外扩 bevel(开口向上张开,刮刀不刮边),
    #      但四角圆角半径与窗口相同 —— 跟 B 面一样的圆弧,
    #      而不是 OCC 倒角那种外偏放大的 R+bevel
    #    - 直边壁 45°(bevel = cover_h-0.4 近全高),压紧面仍全程有效
    cover = rounded_square_solid(jig, cover_h, r_out)
    pad = COVER_LOFT_PAD  # 锥体两端各伸出 pad,避免与盖板上下表面共面布尔
    if p.get("_compact_stencil_frame"):
        # Keep the actual stencil contact face full width. A straight prism
        # keeps this narrow profile independent of loft and chamfer tolerances.
        opening = poly_solid(window_poly.exterior.coords, cover_h + 2 * pad)
        cover = cover - opening.moved(bd.Location((0, 0, -pad)))
    else:
        bevel = cover_h - COVER_BEVEL_OFFSET
        pl_r = p["_platter_radius"]
        win_r = (pl_r + 0.4) if pl_r > 0.05 else 0.4
        minx, miny, maxx, maxy = window_poly.bounds
        bot = rounded_rect_poly(minx - pad, miny - pad, maxx + pad, maxy + pad, win_r)
        top = rounded_rect_poly(
            minx - pad - bevel, miny - pad - bevel,
            maxx + pad + bevel, maxy + pad + bevel, win_r,
        )
        cone = loft_cone(bot.exterior.coords, top.exterior.coords, -pad, cover_h + pad)
        cover = cover - cone

    # 3. 4 角定位柱过孔(与 insert 定位柱同心):默认 Ø9.45 全厚贯穿,
    #    柱穿过对应孔为装配组件定位(免螺丝)
    positions = corner_screw_positions(window_poly, jig, p)
    r_post_hole = post_hole_radius(p)  # 柱 Ø9 + 可配置径向间隙
    holes = _cylinders_at(positions, r_post_hole, cover_h + 0.2, cover_h / 2)

    # 4. 周圈螺丝过孔(B 面配置)
    holes += _cylinders_at(compute_perimeter_screw_positions(jig, window_poly, spacing),
                           peri_d / 2, cover_h + 0.2, cover_h / 2)
    return _cut_all(cover, holes)


def build_base(p):
    """B 面底座:反向拔模窗口 + 周圈通孔 + 4 角定位柱孔 + (可选) 周圈螺母反沉孔

    周圈通孔贯穿整个 base (z=-0.1..4.1),配合 cover 周圈孔位:
    - 默认 use_hex_nut=True 时,底面开口对应六角螺母沉孔
      (z=0..nut_h+gap),适配机丝螺丝 + 螺母锁紧,装好后底面平整
    - use_hex_nut=False 时,只保留通孔,用户自攻螺丝拧入塑料

    周圈孔径 / 螺母对边 / 螺母厚度 由 screw_spec 自动套用
    (GB/T 5277 + GB/T 6170);用户在高级区手动覆盖 peri_screw_d /
    nut_across_flats / nut_height 时以覆盖值为准。
    """
    p = _jig_placed_params(p)
    jig = p["jig_size"]
    base_h = p["base_height"]
    r_out = p.get("outer_corner_radius", 5.0)
    peri_d, nut_across, nut_h = peri_screw_params(p)
    spacing = p["screw_spacing"]

    _slot, _platter, window_poly, _shaped = get_polys(p)

    # 1. 平板 + 窗口直孔
    base = rounded_square_solid(jig, base_h, r_out)
    win = poly_solid(window_poly.exterior.coords, base_h + 0.2)
    base = base - win.moved(bd.Location((0, 0, -0.1)))

    # 2. 窗口顶缘拔模倒角(底面开口更大 1mm/边,翻转 insert 时凸台易入)
    #    在钻孔之前,避免孔缘参与倒角
    if not p.get("_compact_stencil_frame"):
        win_half = max(window_poly.bounds[2], window_poly.bounds[3]) + BASE_WINDOW_BEVEL
        base = chamfer_edges_at(base, base_h, BASE_WINDOW_BEVEL, win_half)

    # 3. 周圈通孔(贯穿,与 cover/insert 过孔同心)
    screw_positions = compute_perimeter_screw_positions(jig, window_poly, spacing)
    holes = _cylinders_at(screw_positions, peri_d / 2, base_h + 0.2, base_h / 2)

    # 4. 4 角定位柱孔(与 cover 角孔同尺寸,默认 Ø9.45,一一对应):
    #    翻面/换面装配时收定位柱
    holes += _cylinders_at(corner_screw_positions(window_poly, jig, p),
                           post_hole_radius(p), base_h + 0.2, base_h / 2)
    base = _cut_all(base, holes)

    # 5. 周圈螺母反沉孔(可选):从底面开口,深 = nut_h + 0.2,
    #    配合机丝螺丝 + 螺母锁紧(替代自攻);六边形适配螺母外形,防转
    if p.get("use_hex_nut", True):
        nut_gap = 0.2                                      # 深度余量 0.2mm
        nut_clearance = float(p.get("nut_pocket_clearance", 0.2))
        if not math.isfinite(nut_clearance) or not 0 <= nut_clearance <= 1:
            raise ValueError("螺母槽单侧间隙必须在 0~1 mm 之间")
        # 每个平面向外留装配间隙,槽对边 = 螺母对边 + 2 × 单侧间隙。
        r_hex = (nut_across + 2 * nut_clearance) / math.sqrt(3)
        hex_pts = [
            (r_hex * math.cos(i * math.pi / 3.0),
             r_hex * math.sin(i * math.pi / 3.0))
            for i in range(6)
        ]
        if screw_positions:
            with BuildPart() as bp:
                with BuildSketch(Plane.XY):
                    with BuildLine():
                        Polyline(*[bd.Vector(px, py, 0) for px, py in hex_pts], close=True)
                    make_face()
                extrude(amount=nut_h + nut_gap)
            # Z=0..nut_h+gap(底面开口)
            base = _cut_all(base, [bp.part.moved(bd.Location((x, y, 0))) for x, y in screw_positions])

    return base


# ---------------------------------------------------------------------------
# PCB 钢网(一体式,自带卡槽,独立使用)
# ---------------------------------------------------------------------------

def poly_solid_rings(exterior, holes, height):
    """外轮廓 + 内孔列表 → 带孔 extruded solid(z: 0..height)。
    失败返回 None(调用方可降级为 poly_solid 仅外轮廓)。"""
    ext = list(exterior)
    if len(ext) > 1 and tuple(ext[0]) == tuple(ext[-1]):
        ext = ext[:-1]
    if len(ext) < 3:
        return None
    ring_lists = [ext]
    for h in holes or []:
        # h 可能是点列表,也可能是 shapely LinearRing(geom.interiors)
        hl = list(h.coords) if hasattr(h, "coords") else list(h)
        if len(hl) > 1 and tuple(hl[0]) == tuple(hl[-1]):
            hl = hl[:-1]
        if len(hl) >= 3:
            ring_lists.append(hl)
    try:
        with BuildPart() as p:
            with BuildSketch(Plane.XY) as s:
                with BuildLine() as l:
                    Polyline(*[bd.Vector(x, y, 0) for x, y in ring_lists[0]], close=True)
                make_face()
                for hole_ring in ring_lists[1:]:
                    with BuildLine() as l:
                        Polyline(*[bd.Vector(x, y, 0) for x, y in hole_ring], close=True)
                    make_face(mode=bd.Mode.SUBTRACT)
            extrude(amount=height)
        return p.part
    except Exception:
        return None


def _pad_to_parts(pad):
    """焊盘条目 → (parts, pad_polarity)。支持三种格式:
    1. dict {"parts":[{polarity,points,holes}], "polarity": "D"} (光绘机新格式)
    2. list of part dict(序列化后的新格式)
    3. flat 顶点列表 [[x,y],...](旧格式)"""
    if isinstance(pad, dict):
        return pad.get("parts", []) or [], str(pad.get("polarity", "D")).upper()
    if isinstance(pad, list) and pad and isinstance(pad[0], dict):
        return pad, "D"
    return ([{"polarity": "D", "points": pad}] if len(pad) >= 3 else []), "D"


def _build_pad_solid(geom, height):
    """shapely 几何 → extruded solid(带内孔);失败返回 None"""
    # Y 镜像等操作会把环方向翻成 CW,先统一:外环 CCW / 内环 CW
    geom = shapely_orient(geom, 1.0)
    solid = poly_solid_rings(geom.exterior.coords, geom.interiors, height)
    if solid is None:
        solid = poly_solid(geom.exterior.coords, height)
    return solid


def _ring_coords(ring):
    """shapely 环 → 干净点列(去闭合重复点)"""
    pts = list(ring.coords) if hasattr(ring, "coords") else list(ring)
    if len(pts) > 1 and tuple(pts[0]) == tuple(pts[-1]):
        pts = pts[:-1]
    return pts


def _shapely_face(g, z):
    """shapely 多边形(带内孔)→ z 平面上的 OCC 平面 face。失败 None。
    外环 CCW / 内环 CW(shapely_orient 保证),face 法向 +Z。"""
    g = shapely_orient(g, 1.0)
    mk = BRepBuilderAPI_MakePolygon()
    for x, y in _ring_coords(g.exterior):
        mk.Add(gp_Pnt(x, y, z))
    mk.Close()
    if not mk.IsDone():
        return None
    mkf = BRepBuilderAPI_MakeFace(mk.Wire())
    if not mkf.IsDone():
        return None
    face = mkf.Face()
    for hole in g.interiors:
        mkh = BRepBuilderAPI_MakePolygon()
        for x, y in _ring_coords(hole):
            mkh.Add(gp_Pnt(x, y, z))
        mkh.Close()
        if not mkh.IsDone():
            return None
        mkf2 = BRepBuilderAPI_MakeFace(face, mkh.Wire())
        if not mkf2.IsDone():
            return None
        face = mkf2.Face()
    return face


def _ocp_prisms(geoms, z0, height):
    """shapely 多边形列表 → OCC 棱柱 shape 列表(绕过 build123d 构建器)。
    先 shapely union 合并:重叠焊盘融合、结果两两不相交(Glue 布尔前提)。
    支持带内孔多边形(热焊盘等)。"""
    if height <= 0.001:
        return []
    merged = shapely_union(geoms)
    if merged.is_empty:
        return []
    polys = (list(merged.geoms) if merged.geom_type == "MultiPolygon"
             else [merged] if merged.geom_type == "Polygon" else [])
    shapes = []
    for g in polys:
        if g.geom_type != "Polygon" or g.area < 1e-6:
            continue
        face = _shapely_face(g, z0)
        if face is None:
            raise RuntimeError("钢网轮廓或开孔构建失败")
        prism = BRepPrimAPI_MakePrism(face, gp_Vec(0, 0, height))
        if not prism.IsDone():
            raise RuntimeError("钢网挤出失败")
        shapes.append(prism.Shape())
    return shapes


def _glue_cut(part, shapes):
    """并行 + Glue 布尔切割。shapes 必须两两不相交(调用前 shapely union
    已保证);Glue 模式让 OCC 跳过工具间求交,千级工具快 ~4 倍。
    注意:Glue BOP 不接受 COMPOUND 作为参数(静默无效)—— 上次 Glue
    切割的结果是包着实体的 COMPOUND,续切前必须解包成 solid。"""
    builder = BRep_Builder()
    comp = TopoDS_Compound()
    builder.MakeCompound(comp)
    for s in shapes:
        builder.Add(comp, s)
    cut = BRepAlgoAPI_Cut()
    args = TopTools_ListOfShape()
    if part.wrapped.ShapeType() == TopAbs_ShapeEnum.TopAbs_COMPOUND:
        for solid in part.solids():
            args.Append(solid.wrapped)
    if args.Extent() == 0:
        args.Append(part.wrapped)
    tools = TopTools_ListOfShape()
    tools.Append(comp)
    cut.SetArguments(args)
    cut.SetTools(tools)
    cut.SetRunParallel(True)
    cut.SetGlue(BOPAlgo_GlueEnum.BOPAlgo_GlueShift)
    cut.Build()
    if not cut.IsDone():
        raise RuntimeError("OCC Glue 布尔切割失败")
    return bd.Part(cut.Shape())


def _glue_cut_or_fallback(part, shapes):
    """Glue 切割,失败降级为 build123d 串行布尔(慢但兼容)"""
    if not shapes:
        return part
    try:
        return _glue_cut(part, shapes)
    except Exception:
        builder = BRep_Builder()
        comp = TopoDS_Compound()
        builder.MakeCompound(comp)
        for s in shapes:
            builder.Add(comp, s)
        return part - bd.Compound(comp)


def _chamfer_ring_arc(shape, total_h, pocket_half):
    """卡槽环圈弧段的顶缘 0.2 小倒角(入口防刮伤 PCB)。
    只在环圈小实体上做(边数 ~几十),避免在带几千焊盘孔的完整件上
    遍历全部边。倒角边 = 顶面(z≈total_h)且在卡槽开口附近的边,
    与旧版(整件倒角)选择结果一致。失败返回原 shape。"""
    try:
        with BuildPart() as bp:
            add(bd.Part(shape))
            cands = []
            for e in bp.edges():
                c = e.center()
                if abs(c.Z - total_h) > 0.1:
                    continue
                bb = e.bounding_box()
                if max(abs(bb.min.X), abs(bb.max.X),
                       abs(bb.min.Y), abs(bb.max.Y)) < pocket_half + 0.5:
                    cands.append(e)
            if cands:
                chamfer(cands, length=0.2)
                return bp.part.wrapped
    except Exception:
        pass
    return shape


def _stagger_pad_geoms(pad_geoms, gap_thr, offset):
    """密脚错排(参考 Dream_maker):质心间距 < gap_thr 的焊盘连成链,
    链长 ≥3 判为密脚排(0.5mm 间距 QFP/QFN 等),链内二着色隔位沿局部
    法向 ±offset 交错偏移 —— 相邻开孔互相错开,阻焊桥变宽,减少连锡。"""
    # LPC entries restore material at their original coordinates. They are not
    # component pins and cannot create a dense-pin chain or be staggered.
    dark_indices = [index for index, (_, polarity) in enumerate(pad_geoms) if polarity == "D"]
    n = len(dark_indices)
    if n < 3 or offset <= 0 or gap_thr <= 0:
        return pad_geoms
    cents = [(pad_geoms[index][0].centroid.x, pad_geoms[index][0].centroid.y)
             for index in dark_indices]
    g2 = gap_thr * gap_thr

    # 邻接(质心距 < 阈值)→ union-find 连通链
    parent = list(range(n))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    # A pin can only reach its own cell or the eight adjacent cells. Build
    # adjacency once instead of comparing every pad pair, then comparing every
    # pair again inside each connected chain on large boards.
    adjacency = [[] for _ in range(n)]
    cells = {}
    for i, (x, y) in enumerate(cents):
        cell_x, cell_y = math.floor(x / gap_thr), math.floor(y / gap_thr)
        for nx in range(cell_x - 1, cell_x + 2):
            for ny in range(cell_y - 1, cell_y + 2):
                for j in cells.get((nx, ny), ()):
                    dx, dy = x - cents[j][0], y - cents[j][1]
                    if dx * dx + dy * dy < g2:
                        parent[find(i)] = find(j)
                        adjacency[i].append(j)
                        adjacency[j].append(i)
        cells.setdefault((cell_x, cell_y), []).append(i)
    # Retain the previous traversal/tie order, independent of grid cell order.
    for neighbors in adjacency:
        neighbors.sort()

    chains = {}
    for i in range(n):
        chains.setdefault(find(i), []).append(i)

    def canon_normal(nx, ny):
        """法向方向规范化:统一翻到 +Y 半平面(Y≈0 时取 +X),保证链内相邻焊盘的法向可比"""
        if ny < -1e-12 or (abs(ny) <= 1e-12 and nx < 0):
            return -nx, -ny
        return nx, ny

    out = list(pad_geoms)
    for idxs in chains.values():
        if len(idxs) < 3:
            continue
        adj = {i: adjacency[i] for i in idxs}
        # 二着色(路径/偶环严格隔位;奇环个别相邻对同色,影响可忽略)
        color = {}
        for start in idxs:
            if start in color:
                continue
            color[start] = 0
            queue = [start]
            while queue:
                i = queue.pop()
                for j in adj[i]:
                    if j not in color:
                        color[j] = 1 - color[i]
                        queue.append(j)
        # 隔位 ±法向偏移:法向 = 两近邻连线(局部切向)的垂线
        for i in idxs:
            nbrs = sorted(adj[i],
                          key=lambda j: (cents[i][0] - cents[j][0]) ** 2
                          + (cents[i][1] - cents[j][1]) ** 2)
            if not nbrs:
                continue
            if len(nbrs) >= 2:
                tx = cents[nbrs[0]][0] - cents[nbrs[1]][0]
                ty = cents[nbrs[0]][1] - cents[nbrs[1]][1]
            else:
                tx = cents[nbrs[0]][0] - cents[i][0]
                ty = cents[nbrs[0]][1] - cents[i][1]
            tl = math.hypot(tx, ty)
            if tl < 1e-9:
                continue
            nx, ny = canon_normal(-ty / tl, tx / tl)
            s = offset if color.get(i) else -offset
            source_index = dark_indices[i]
            out[source_index] = (shapely_translate(out[source_index][0], nx * s, ny * s),
                                 out[source_index][1])
    return out


def _grid_pad_geom(geom, size_thr, bar_w):
    """大孔开网格(参考 Dream_maker):单边 > size_thr 的开孔加十字网格条,
    分割成多个小开口 —— 大面积锡膏改为网格状漏下,印刷更均匀、不塌陷。
    只在子开口仍 ≥ 最小宽度时才加条(防止切出细条)。"""
    if geom.geom_type == "MultiPolygon":
        parts = [_grid_pad_geom(g, size_thr, bar_w) for g in geom.geoms
                 if g.geom_type == "Polygon"]
        return shapely_union(parts) if parts else geom
    if geom.geom_type != "Polygon":
        return geom
    minx, miny, maxx, maxy = geom.bounds
    w, h = maxx - minx, maxy - miny
    if max(w, h) <= size_thr:
        return geom
    cx, cy = geom.centroid.x, geom.centroid.y
    # 子开口最小保留宽度:随 size_thr 动态调整,避免减小阈值后小焊盘仍无法网格化
    # (原固定 0.8 导致门槛恒为 bar_w+1.6≈2.1mm,size_thr 减到 2 以下无效果)
    # size_thr 大时保持 0.8 保证强度;size_thr 小时按比例缩小,最小 0.3mm
    min_cell = max(0.3, min(0.8, size_thr * 0.4))
    bars = []
    if w >= bar_w + 2 * min_cell:
        bars.append(shapely_box(cx - bar_w / 2, miny - 0.5,
                                cx + bar_w / 2, maxy + 0.5))
    if h >= bar_w + 2 * min_cell:
        bars.append(shapely_box(minx - 0.5, cy - bar_w / 2,
                                 maxx + 0.5, cy + bar_w / 2))
    if not bars:
        return geom
    out = geom.difference(shapely_union(bars))
    if out.is_empty or out.area < 1e-6:
        return geom
    return out


def _is_test_point_candidate(pad, geom, max_dia):
    """An unlabelled, solid circular flash, before shrink/simplify.

    Paste geometry cannot prove a pad is a test point. Unknown/legacy shapes,
    rounded rectangles, multipart macros and circles with holes must be kept.
    """
    if (not isinstance(pad, dict) or pad.get("padRole") in ("component", "testpoint")
            or pad.get("type") != "circle"
            or str(pad.get("polarity", "D")).upper() != "D"
            or geom.geom_type != "Polygon" or len(geom.interiors) != 0):
        return False
    parts = pad.get("parts", [])
    if (len(parts) != 1 or parts[0].get("polarity", "D") != "D"
            or parts[0].get("holes")):
        return False
    x0, y0, x1, y1 = geom.bounds
    w, h = x1 - x0, y1 - y0
    if min(w, h) <= 1e-6 or max(w, h) > max_dia or max(w, h) / min(w, h) > 1.02:
        return False
    # A true circle has uniform vertex radii. Area alone also matches many
    # rounded squares; do not infer circularity from an area/bounds ratio.
    center = geom.centroid
    radii = [math.hypot(x - center.x, y - center.y) for x, y in geom.exterior.coords[:-1]]
    return (len(radii) >= 12 and min(radii) > 1e-6
            and max(radii) / min(radii) <= 1.02
            and 0.76 <= geom.area / (w * h) <= 0.80)


def _filter_test_point_pads(pad_geoms, sources, candidates, isolation, roles=None):
    """Use explicit X2 roles first, then conservative geometry for unlabelled pads.

    Large neighbouring pads can have distant centroids; shrinking a pad must not
    turn it into an isolated candidate either. Regular rows protect sparse
    connector pins even when their pitch exceeds the isolation setting.
    """
    roles = roles or [None] * len(pad_geoms)
    centers = [(g.centroid.x, g.centroid.y) for g in sources]
    sizes = [(g.bounds[2] - g.bounds[0], g.bounds[3] - g.bounds[1]) for g in sources]
    # A local index bounds the row search; no board-wide all-pairs array search.
    search_radius = 10.0  # up to two 5mm connector pitches
    buckets = {}
    edge_buckets = {}
    rotated_sizes = {}

    def same_size(i, j):
        w, h = sizes[j]
        width, height = sizes[i]
        if min(w, h) <= 1e-6:
            return False
        if max(w / width, width / w, h / height, height / h) <= 1.15:
            return True
        # A connector's square first pin can be rotated relative to the axes.
        # Only compute its oriented dimensions when the cheap bounds test fails.
        if j not in rotated_sizes:
            points = list(sources[j].minimum_rotated_rectangle.exterior.coords)
            rotated_sizes[j] = sorted([math.dist(points[0], points[1]), math.dist(points[1], points[2])])
        w, h = rotated_sizes[j]
        return min(w, h) > 1e-6 and max(w / width, width / w, h / height, height / h) <= 1.15

    def cells(bounds, margin=0):
        x0, y0, x1, y1 = bounds
        for bx in range(math.floor((x0 - margin) / search_radius), math.floor((x1 + margin) / search_radius) + 1):
            for by in range(math.floor((y0 - margin) / search_radius), math.floor((y1 + margin) / search_radius) + 1):
                yield bx, by

    for i, (cx, cy) in enumerate(centers):
        key = (math.floor(cx / search_radius), math.floor(cy / search_radius))
        buckets.setdefault(key, []).append(i)
        for cell in cells(sources[i].bounds):
            edge_buckets.setdefault(cell, []).append(i)

    def in_regular_row(i):
        cx, cy = centers[i]
        bx, by = math.floor(cx / search_radius), math.floor(cy / search_radius)
        neighbours = []
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for j in buckets.get((bx + dx, by + dy), []):
                    if i == j or pad_geoms[j][1] != "D":
                        continue
                    other = sources[j]
                    if other.geom_type != "Polygon" or len(other.interiors):
                        continue
                    if not same_size(i, j):
                        continue
                    vx, vy = centers[j][0] - cx, centers[j][1] - cy
                    distance = math.hypot(vx, vy)
                    if 1e-6 < distance <= search_radius:
                        neighbours.append((distance, vx, vy))
        neighbours.sort()
        neighbours = neighbours[:16]
        for length, vx, vy in neighbours:
            # At least three equally spaced, same-size pads. Support arbitrary
            # rotation, middle/end pins and a square first pin in a circular row.
            for _, wx, wy in neighbours:
                for multiple in (-1, 2):
                    tolerance = max(0.03, length * abs(multiple) * 0.05)
                    if math.hypot(wx - multiple * vx, wy - multiple * vy) <= tolerance:
                        return True
        return False

    kept = []
    for i, entry in enumerate(pad_geoms):
        if entry[1] == "D" and roles[i] == "testpoint":
            continue  # Explicit TestPad is stronger evidence than a geometric pattern.
        isolated = False
        if roles[i] != "component" and candidates[i] and len(pad_geoms) >= 2 and isolation > 0:
            nearby = {j for cell in cells(sources[i].bounds, isolation)
                      for j in edge_buckets.get(cell, []) if i != j}
            isolated = not any(sources[i].distance(sources[j]) <= isolation for j in nearby)
            if isolated and in_regular_row(i):
                isolated = False
        if not isolated:
            kept.append(entry)
    return kept


# Material kept between an opening and the edge of a frameless sheet (mm).
FLAT_SHEET_MIN_EDGE = 1.0


def _stencil_board_polys(p, side):
    pocket_clr = float(p.get("pocket_clearance", 0.1))
    # PCB 板框多边形(居中坐标系);top 面翻面入槽 → Y 镜像
    outline_pts = p.get("pcb_outline_points", [])
    if len(outline_pts) >= 3:
        if side == "top":
            outline_pts = [(x, -y) for x, y in outline_pts]
        base_poly = shapely_orient(ShapelyPolygon(outline_pts), 1.0)
        if not base_poly.is_valid:
            base_poly = base_poly.buffer(0)
    else:
        # 矩形兜底:上下对称,Y 镜像后不变
        w, h = p["pcb_size_x"] / 2, p["pcb_size_y"] / 2
        base_poly = shapely_box(-w, -h, w, h)

    if base_poly.is_empty:
        raise ValueError("PCB 板框多边形为空")

    # 卡槽 = 板框 + 间隙
    pocket_poly = base_poly.buffer(pocket_clr, join_style=1, resolution=RES).simplify(0.02)
    return base_poly, pocket_poly


def _compose_exposures(entries):
    """Apply Gerber D/C exposures in order, batching consecutive equal polarity.

    Clear only removes material already drawn; a later dark object can refill
    it. The same rule applies to primitives inside one macro aperture.
    """
    material = None
    for polarity, group in groupby(entries, key=lambda entry: entry[1]):
        geoms = [geom for geom, _ in group]
        # Leading clear primitives/objects have nothing to erase.
        if polarity == "C" and (material is None or material.is_empty):
            continue
        geom = geoms[0] if len(geoms) == 1 else shapely_union(geoms)
        if polarity == "C":
            material = material.difference(geom)
        else:
            material = geom if material is None or material.is_empty else material.union(geom)
    return shapely_union([]) if material is None else material


def _pad_aperture_scale(pad):
    """A present 100 means original size, overriding global shrink."""
    scale = pad.get("apertureScale") if isinstance(pad, dict) else None
    if type(scale) in (int, float) and 50 <= scale <= 200 and scale == round(scale):
        return int(scale)
    return None


def _rect_edge_lengths(rect):
    if rect.geom_type != "Polygon":
        return 0.0, 0.0
    points = rect.exterior.coords
    return sorted((math.dist(points[0], points[1]), math.dist(points[1], points[2])))


def _shape_stencil_pad(geom, polarity, factor):
    if factor != 1:
        geom = shapely_scale_aff(geom, xfact=factor, yfact=factor, origin="centroid")
        if geom.is_empty or geom.area < 1e-6:
            return geom
    # Round-ended or concave single dark pads gain square corners without
    # shifting their original orientation. Keep holed and multipart macros.
    if polarity == "D" and geom.geom_type == "Polygon" and not geom.interiors:
        rect = geom.minimum_rotated_rectangle
        short, long = _rect_edge_lengths(rect)
        if short > 1e-6:
            hull_area = geom.convex_hull.area
            if long / short > 1.15 or (hull_area > 1e-9 and geom.area / hull_area < 0.92):
                geom = rect
    # Limit OCC mesh complexity without losing holes or disconnected pieces.
    return geom.simplify(0.02, preserve_topology=True)


def _prepare_stencil_pads(p, side, pocket_poly, audit=False, overlap_inputs=None, clip_to_pocket=True):
    """Shared aperture pipeline for manufacturing and the 2D inspection view."""
    pad_shrink = float(p.get("pad_shrink", 0.0)) / 100.0
    global_factor = max(0.05, 1.0 - pad_shrink) if pad_shrink > 0 else 1.0
    do_stagger = bool(p.get("stencil_stagger", False))      # 密脚错排
    stagger_gap = float(p.get("stencil_stagger_gap", 0.55))
    stagger_off = float(p.get("stencil_stagger_offset", 0.15))
    # 默认过滤测试点:优先 X2 用途属性,否则结合圆形、尺寸、孤立性与排列。
    filter_tp = bool(p.get("stencil_filter_test_points", True))
    tp_max_dia = float(p.get("stencil_test_point_max_dia", 1.9))
    tp_iso = float(p.get("stencil_test_point_isolation", 1.5))
    do_grid = bool(p.get("stencil_grid", False))           # 大孔开网格
    grid_size = float(p.get("stencil_grid_size", 2.0))
    grid_bar = float(p.get("stencil_grid_bar", 0.5))
    # 焊盘来源:top 兜底读旧字段 stencil_pads;bottom 只读 stencil_pads_bottom
    if side == "bottom":
        pads_list = p.get("stencil_pads_bottom", [])
    else:
        pads_list = p.get("stencil_pads_top", p.get("stencil_pads", []))

    # 3. 焊盘解析(多部件极性/镜像/收缩/简化)
    pad_geoms = []  # [(shapely geom, 焊盘极性)]
    tp_sources, tp_candidates, tp_roles = [], [], []
    source_indices, original, filtered = [], [], []
    overrides, manual_closures, source_shapes = {}, [], {}
    enlarged = {}
    for source_index, pad in enumerate(pads_list):
        parts, pad_pol = _pad_to_parts(pad)
        if not parts:
            continue
        exposures = []
        for part_d in parts:
            pts = part_d.get("points", [])
            holes = [h for h in part_d.get("holes", []) if len(h) >= 3]
            if len(pts) < 3:
                continue
            if side == "top":
                pts = [(x, -y) for x, y in pts]
                holes = [[(x, -y) for x, y in h] for h in holes]
            try:
                g = ShapelyPolygon(pts, holes) if holes else ShapelyPolygon(pts)
            except Exception:
                continue
            if not g.is_valid:
                g = g.buffer(0)
            if g.is_empty or g.area < 1e-6:
                continue
            exposures.append((g, str(part_d.get("polarity", "D")).upper()))
        if not exposures:
            continue
        geom = _compose_exposures(exposures)
        if geom.is_empty or geom.area < 1e-6:
            continue
        source_geom = geom
        decision = pad.get("apertureOverride") if isinstance(pad, dict) and pad_pol == "D" else None
        if decision in ("open", "closed"):
            overrides[source_index] = decision
            if decision == "closed":
                source_shapes[source_index] = geom
        if audit:
            original.append((geom, pad_pol, source_index))
        tp_candidate = filter_tp and _is_test_point_candidate(pad, geom, tp_max_dia)
        # A closed pad keeps its saved scale for reopening. Its closure mask
        # stays the same as before, so the saved scale cannot cover neighbours.
        scale = _pad_aperture_scale(pad) if pad_pol == "D" and decision != "closed" else None
        factor = global_factor if scale is None else scale / 100
        geom = _shape_stencil_pad(geom, pad_pol, factor)
        if geom.is_empty or geom.area < 1e-6:
            continue
        if overlap_inputs is not None and factor > global_factor:
            enlarged[source_index] = source_geom
        pad_geoms.append((geom, pad_pol))
        source_indices.append(source_index)
        if filter_tp:
            tp_sources.append(source_geom)
            tp_candidates.append(tp_candidate)
            role = pad.get("padRole") if isinstance(pad, dict) else None
            # Probe metadata supplements geometric inference, not explicit X2
            # TestPad attributes. Respect the user's maximum-diameter setting.
            if (isinstance(pad, dict) and pad.get("padRoleSource") == "flying-probe"
                    and max(source_geom.bounds[2] - source_geom.bounds[0],
                            source_geom.bounds[3] - source_geom.bounds[1]) > tp_max_dia + 1e-6):
                role = None
            # Manual decisions override both explicit and inferred filtering.
            # Closed pads remain neighbours until automatic inference finishes.
            if decision in ("open", "closed"):
                role = "component"
            tp_roles.append(role)

    entry_sources = {id(entry): index for entry, index in zip(pad_geoms, source_indices)} if overrides or enlarged else {}
    if filter_tp:
        kept = _filter_test_point_pads(pad_geoms, tp_sources, tp_candidates, tp_iso, tp_roles)
        if audit:
            kept_ids = {id(entry) for entry in kept}
            filtered = [(tp_sources[i], source_indices[i],
                         ("probe" if pads_list[source_indices[i]].get("padRoleSource") == "flying-probe"
                          else "explicit") if tp_roles[i] == "testpoint" else "inferred")
                        for i, entry in enumerate(pad_geoms) if id(entry) not in kept_ids]
        pad_geoms = kept

    if overrides:
        # The retained objects are the original tuples, allowing index lookup
        # without geometry equality (which is expensive and ambiguous).
        kept = []
        for entry in pad_geoms:
            source_index = entry_sources[id(entry)]
            if overrides.get(source_index) == "closed":
                manual_closures.extend([entry[0], source_shapes[source_index]])
            else:
                kept.append(entry)
        pad_geoms = kept

    baseline = {}
    if enlarged:
        tracked_indices = [entry_sources[id(entry)] for entry in pad_geoms]
        baseline = {index: _shape_stencil_pad(enlarged[index], "D", global_factor)
                    for index in tracked_indices if index in enlarged}

    # 密脚错排(隔位 ±法向偏移)
    if do_stagger and len(pad_geoms) >= 3:
        staggered = _stagger_pad_geoms(pad_geoms, stagger_gap, stagger_off)
        if baseline:
            # Keep the actual stagger offset fixed when comparing the same
            # opening without its local enlargement.
            for index, before, after in zip(tracked_indices, pad_geoms, staggered):
                if index in baseline and before is not after:
                    from_center, to_center = before[0].centroid, after[0].centroid
                    baseline[index] = shapely_translate(baseline[index],
                                                       to_center.x - from_center.x,
                                                       to_center.y - from_center.y)
        pad_geoms = staggered
    # 大孔开网格(只对 D 极性开口;C 极性是恢复材料,不网格化)
    if do_grid:
        pad_geoms = [((_grid_pad_geom(g, grid_size, grid_bar) if pol == "D"
                       else g), pol) for g, pol in pad_geoms]
        if baseline:
            baseline = {index: _grid_pad_geom(g, grid_size, grid_bar) if not g.is_empty else g
                        for index, g in baseline.items()}

    if baseline:
        overlap_inputs.append((list(zip(tracked_indices, pad_geoms)), baseline))

    # Mixed image polarity must be composited before manufacturing. Keeping all
    # clear masks until the end would erase later dark refills. Ordinary all-D
    # files retain the original list and existing batched manufacturing union.
    if any(polarity == "C" for _, polarity in pad_geoms):
        pad_geoms = [(_compose_exposures(pad_geoms), "D")]
    dark_geoms = []
    for geom, _ in pad_geoms:
        g = geom.intersection(pocket_poly) if clip_to_pocket else geom
        if g.is_empty or g.area < 1e-6:
            continue
        dark_geoms.append(g)
    # User closures are a final editing mask, independent of source exposure
    # order, and must still seal overlapping later dark/open objects.
    clear_geoms = [g.intersection(pocket_poly) if clip_to_pocket else g for g in manual_closures]

    return dark_geoms, clear_geoms, original, filtered


def _inspection_polygons(geom):
    """JSON polygons with interior rings; never merge rings with even-odd XOR."""
    if geom.is_empty:
        return []
    if geom.geom_type == "Polygon":
        ring = lambda coords: [[round(x, 6), round(y, 6)] for x, y in coords]
        return [{"outer": ring(geom.exterior.coords),
                 "holes": [ring(h.coords) for h in geom.interiors]}]
    return [polygon for child in getattr(geom, "geoms", [])
            for polygon in _inspection_polygons(child)]


def _inspection_overlaps(entries, baseline, clip):
    """Report additional, positive-area intersections introduced by local enlargement.

    The same area can belong to several pairs when three or more pads overlap.
    Touching only at an edge/point has no polygon and does not count here.
    """
    dark = [(index, g) for index, (g, pol) in entries if pol == "D" and not g.is_empty]
    if len(dark) < 2 or clip.is_empty:
        return []
    clears = [(index, g) for index, (g, pol) in entries if pol == "C" and not g.is_empty]
    dark_tree = STRtree([g for _, g in dark])
    clear_tree = STRtree([g for _, g in clears]) if clears else None
    conflicts = []
    for i, (index, geom) in enumerate(dark):
        if index not in baseline:
            continue
        previous_geom = baseline[index]
        for j in dark_tree.query(geom, predicate="intersects"):
            other_index, other = dark[j]
            if i == j or (j < i and other_index in baseline):
                continue
            previous_other = baseline.get(other_index, other)
            # Duplicate Gerber flashes enlarged together still make one hole.
            if (other_index in baseline and geom.bounds == other.bounds
                    and previous_geom.equals(previous_other) and geom.equals(other)):
                continue
            overlap = geom.intersection(other)
            if overlap.area < 1e-6:
                continue
            previous = previous_geom.intersection(previous_other)
            overlap = overlap.difference(previous).intersection(clip)
            if overlap.area < 1e-6:
                continue
            first = min(index, other_index)
            if clear_tree is not None:
                # A later clear removes the contribution of the earlier dark
                # pad, even if a still later dark pad fills the same area again.
                masks = [clears[k][1] for k in clear_tree.query(overlap)
                         if clears[k][0] > first]
                if masks:
                    overlap = overlap.difference(shapely_union(masks))
            if overlap.area >= 1e-6:
                conflicts.append({"sourceIndices": [first, max(index, other_index)],
                                  "polygons": _inspection_polygons(overlap)})
    return sorted(conflicts, key=lambda item: item["sourceIndices"])


def _dxf_kerf_compensation_width(params):
    width = params.get("dxf_kerf_compensation_mm", 0.0)
    if (isinstance(width, bool) or not isinstance(width, (int, float))
            or not math.isfinite(width) or width < 0 or width > 2):
        raise ValueError("DXF 激光切缝补偿宽度必须在 0~2 mm 之间")
    return float(width)


def inspect_stencil(p, side="top"):
    """Return actual aperture masks without OCC solids, meshing or file IO.

    Coordinates follow the manufacturing view (top is Y-mirrored). Counts of
    source pads and connected apertures differ after union/grid/clear polarity.
    """
    if side not in ("top", "bottom"):
        raise ValueError("Unknown stencil side")
    laser_cutting = bool(p.get("laser_cutting", False))
    flat_sheet = _flat_sheet_size(p) is not None
    base, pocket = _stencil_board_polys(p, side)
    overlap_inputs = []
    dark, clear, original, filtered = _prepare_stencil_pads(
        p, side, pocket, audit=True, overlap_inputs=overlap_inputs,
        clip_to_pocket=not laser_cutting)
    raw = _compose_exposures((g, pol) for g, pol, _ in original)
    closed = shapely_union(clear)
    apertures = shapely_union(dark).difference(closed)
    if laser_cutting:
        final = apertures
        overlap_clip = final
    else:
        frame = compute_frame_poly(p)
        if side == "top":
            frame = shapely_scale_aff(frame, xfact=1.0, yfact=-1.0)
        final = apertures.intersection(frame)
        overlap_clip = pocket.intersection(frame).difference(closed)
    kerf_width = _dxf_kerf_compensation_width(p)
    if kerf_width:
        original_openings = len(_inspection_polygons(final))
        compensated = final.buffer(-kerf_width / 2, resolution=RES, join_style=1)
        compensated_openings = _inspection_polygons(compensated)
        if compensated.is_empty or len(compensated_openings) < original_openings:
            raise ValueError("切缝补偿会使部分开孔消失，请减小补偿值")
        final = compensated
    openings = _inspection_polygons(final)
    sheet_result = {}
    if flat_sheet and laser_cutting:
        # The editor keeps board coordinates; cutting needs openings placed on the sheet.
        sheet, placed, _ = _flat_sheet_layout(p, pocket, [final], [])
        if kerf_width:
            sheet = sheet.buffer(kerf_width / 2, resolution=RES, join_style=1)
        sheet_result = {"sheet": {"outline": _inspection_polygons(sheet)[0]["outer"],
                                  "openings": _inspection_polygons(placed[0])}}
    pads_list = p.get("stencil_pads_bottom", []) if side == "bottom" else p.get("stencil_pads_top", p.get("stencil_pads", []))
    pads = []
    for g, pol, index in original:
        if pol != "D":
            continue
        pad = pads_list[index]
        min_x, min_y, max_x, max_y = g.bounds
        pads.append({"sourceIndex": index, "polygons": _inspection_polygons(g),
                     "width": max_x - min_x, "height": max_y - min_y,
                     "shortEdge": _rect_edge_lengths(g.minimum_rotated_rectangle)[0], "area": g.area,
                     "decision": pad.get("apertureOverride", "auto") if isinstance(pad, dict) else "auto"})
    overlaps = []
    if overlap_inputs:
        entries, baseline = overlap_inputs[0]
        overlaps = _inspection_overlaps(entries, baseline, overlap_clip)
    return {
        "side": side, "mirrored": side == "top",
        "outline": _inspection_polygons(base),
        "original": _inspection_polygons(raw), "openings": openings,
        "filtered": [{"sourceIndex": index, "reason": reason,
                      "polygons": _inspection_polygons(g),
                      "width": g.bounds[2] - g.bounds[0], "height": g.bounds[3] - g.bounds[1]}
                     for g, index, reason in filtered],
        "pads": pads, "overlaps": overlaps, **sheet_result,
        "summary": {"sourcePads": len(pads), "filteredPads": len(filtered),
                    "openings": len(openings), "invalidPads": len(pads_list) - len(original)},
    }


def _flat_sheet_size(p):
    """Validated length and width of a frameless sheet, or None for a framed stencil."""
    enabled = p.get("stencil_flat_sheet", False)
    if not isinstance(enabled, bool):
        raise ValueError("无边框平片开关必须为布尔值")
    if not enabled:
        return None
    size = p.get("stencil_sheet_x"), p.get("stencil_sheet_y")
    if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or v <= 0
           for v in size):
        raise ValueError("无边框平片的长宽必须为有效正数")
    return float(size[0]), float(size[1])


def _flat_sheet_layout(p, pocket_poly, dark, clear):
    """Sheet outline and aperture masks, with the board centred on the sheet."""
    size_x, size_y = _flat_sheet_size(p)
    minx, miny, maxx, maxy = pocket_poly.bounds

    def place(geom):
        return shapely_translate(geom, -(minx + maxx) / 2, -(miny + maxy) / 2)

    radius = max(0.0, min(float(p.get("stencil_corner_radius", 3.0)), 20.0, min(size_x, size_y) / 2 - 0.5))
    sheet = rounded_rect_poly(-size_x / 2, -size_y / 2, size_x / 2, size_y / 2, radius)
    dark = [place(g) for g in dark]
    # A clipped opening would silently miss paste, and one touching the edge tears the sheet.
    inner = sheet.buffer(-FLAT_SHEET_MIN_EDGE)
    if any(not inner.covers(g) for g in dark):
        raise ValueError("焊盘开孔超出平片范围，请加大平片尺寸")
    return sheet, dark, [place(g) for g in clear]


def build_stencil(p, side="top"):
    """PCB 钢网:外框 + 顶面 PCB 卡槽 + 槽底薄钢网层(焊盘开孔只穿这一层)

    构建坐标:z=0 = 底面(钢网层/刮刀面,平整),z 向上递增。
    总厚度 = PCB 厚度 + 钢网层厚度。
    PCB 从顶面放入卡槽(焊盘朝下),锡膏从底面钢网层刮入,穿过开孔到达焊盘。
    不依赖夹具,独立使用;无四角定位柱孔(凹槽壁完成 PCB 定位)。

    双面钢网(与 Dream_maker 等实机验证约定一致):
    - side="top":PCB 翻面(绕 X 轴,顶面朝下)放入卡槽 →
      板框与焊盘统一 Y 镜像(y→-y),翻面放入后开孔对准 Top 焊盘。
    - side="bottom":PCB 正放(底面朝下)入槽 → 板框与焊盘用原坐标。

    取放缺口:方向/尺寸与夹具逻辑一致(pry_notch_sides +
    pry_notch_scale × 自动基准),形状为梯形凹陷 —— 长边在里贴槽缘、
    短边朝外,两侧斜坡向内张开(手指进入后越往里越宽,托板空间足),
    底部平直贴齐 PCB 边缘,不倒圆角。

    stencil_flat_sheet:无边框平片,只有钢网层,PCB 居中,长宽由用户给定。
    """
    pcb_t = p["pcb_thickness"]
    stencil_t = float(p.get("stencil_thickness", 0.3))
    if _flat_sheet_size(p) is not None:
        return _build_flat_sheet(p, side, stencil_t)
    frame_w = float(p.get("stencil_frame_width", 12.0))
    total_h = pcb_t + stencil_t
    r_out = p.get("outer_corner_radius", 5.0)

    # 焊盘后处理(参考 Dream_maker,均有开关/参数)
    # 喇叭孔本版禁用:OCC 对"上下开孔尺寸不同"的几何(台阶分层/领环两种
    # 构造均试过)在千级焊盘时平面分割病态慢(2448 焊盘 >3min),而直孔
    # 纯 2D 分层路径 17s。参数保留(协议/工程文件兼容),统一按直孔处理;
    # 未来找到快速构造后把 taper_s 恢复为 max(1.0, taper_pct/100.0)。
    taper_pct = float(p.get("stencil_taper", 105.0))  # noqa: F841(保留解析)
    taper_s = 1.0
    base_poly, pocket_poly = _stencil_board_polys(p, side)
    # 外框 = 与 get_polys 共用 compute_frame_poly,保证凸台钳制与实际生成
    # 钢网外缘是同一个多边形 —— 单一来源改一处即可两端同步
    frame_poly = compute_frame_poly(p)
    if side == "top":
        # 顶层翻面:板框已 Y 镜像(卡槽/焊盘跟着翻),外框必须同步镜像,
        # 否则异形板外框凹陷与卡槽开口方向相反(compute_frame_poly 读的是
        # 原始未镜像的 pcb_outline_points)。镜像翻转环方向,orient 修正回 CCW
        frame_poly = shapely_orient(
            shapely_scale_aff(frame_poly, xfact=1.0, yfact=-1.0), 1.0
        )

    def _build_full():
        # The compound layers share one exact boundary; there is no boolean
        # pocket cutter that needs overlap. An allowance here thins the actual
        # stencil and removes its floor entirely at the supported 0.05 mm size.
        pocket_bottom = stencil_t

        # 2. 2D 构图(shapely,全部平面运算,毫秒~秒级):
        #    取放缺口只切钢网层以上的槽壁(差在 ring 上,底层不挖穿)
        #    → 槽壁让位可直接在平面完成;卡槽环圈 = 外框 - 卡槽。
        #    钢网层是纯棱柱体 → 焊盘开孔同样平面完成,3D 只剩分层挤出
        #    + 一次融合,彻底绕开"几千工具 × 复杂实体"的布尔切割。
        # 取放缺口:方向/尺寸逻辑与夹具一致(pry_notch_sides +
        # pry_notch_scale × 自动基准,钳位同式),形状差异化 ——
        # 从槽缘向外切的浅梯形凹口(长边贴槽缘、短边朝外,两侧
        # 斜坡向内张开,不倒圆角),不贯穿外框,槽壁局部让位,
        # 镊子/手指从上方伸入即可抠起 PCB。
        notch_polys = []
        sides = [
            s for s in (str(x).strip().lower() for x in p.get("pry_notch_sides", ["down"]))
            if s in ("down", "up", "left", "right")
        ]
        # top 面板框已 Y 镜像(翻面入槽),缺口方向须反向映射,
        # 保证顶层/底层缺口在视觉上同侧(用户选"下"就都是"下")
        if side == "top":
            sides = [{"down": "up", "up": "down"}.get(s, s) for s in sides]
        if sides:
            scale = max(0.5, min(1.5, float(p.get("pry_notch_scale", 1.0))))
            minx, miny, maxx, maxy = pocket_poly.bounds
            for nside in sides:
                if nside in ("down", "up"):
                    cu = (minx + maxx) / 2
                    L = maxx - minx
                    edge = maxy if nside == "up" else miny
                else:
                    cu = (miny + maxy) / 2
                    L = maxy - miny
                    edge = maxx if nside == "right" else minx
                sgn = 1 if nside in ("up", "right") else -1
                # 浅梯形凹口:从槽缘(里)向外切一小段(min(4, 边框宽一半)),
                # 不贯穿到外缘 —— 槽壁局部让位,镊子/手指从上方伸入抠起
                # PCB;0.1 切割余量仅保证槽缘切口干净(视觉不可见)
                v_in = edge - sgn * 0.1
                depth = min(4.0, frame_w * 0.5)
                v_out = v_in + sgn * depth
                run = abs(v_out - v_in)
                if run < 1.0:
                    continue
                # 自动基准与夹具同式:边长 15% 与缺口深度(run×0.9)取大,
                # 夹 12~24mm;滑动条比例缩放,钳制边界随板边比例化
                auto_w = max(12.0, min(24.0, max(L * 0.15, run * 0.9)))
                w_s = max(L * 0.06, min(min(30.0, L * 0.5), auto_w * scale))
                w_l = w_s + 2.0 * min(4.0, run * 0.35)
                # 约束收缩:缺口两端距槽角 ≥2mm
                sc = min(1.0, (L / 2 - 2.0) / (w_l / 2))
                if sc < 1.0:
                    w_s, w_l = w_s * sc, w_l * sc
                if w_s < 6.0:
                    continue
                if nside in ("down", "up"):
                    npts = [(cu - w_s / 2, v_out), (cu + w_s / 2, v_out),
                            (cu + w_l / 2, v_in), (cu - w_l / 2, v_in)]
                else:
                    npts = [(v_out, cu - w_s / 2), (v_out, cu + w_s / 2),
                            (v_in, cu + w_l / 2), (v_in, cu - w_l / 2)]
                # 长边(w_l)在里贴槽缘、短边(w_s)朝外:外口收窄,两侧
                # 斜坡向内张开,手指进入后越往里越宽(托板空间更足)
                notch_poly = ShapelyPolygon(npts)
                # 四角圆角过渡:梯形是从外框挖掉的部分,其凸角减到实体
                # 上对应实体凹角 → 用 buffer(+r).buffer(-r) 让梯形凸角
                # 外凸,减完实体凹角即为凹圆角(圆弧朝外框方向过渡);
                # r 随缺口尺寸自适应,上限 1.5mm
                r_n = min(1.5, w_s / 4, run / 4)
                if r_n >= 0.5:
                    rounded = (
                        notch_poly.buffer(r_n, resolution=8)
                        .buffer(-r_n, resolution=8)
                    )
                    if not rounded.is_empty and rounded.geom_type == "Polygon":
                        notch_poly = rounded
                if not notch_poly.is_empty and notch_poly.geom_type == "Polygon":
                    notch_polys.append(notch_poly)
        frame_2d = frame_poly  # 钢网层保持完整(底层不被缺口挖穿)
        ring_2d = frame_poly.difference(pocket_poly)
        if notch_polys:
            # 缺口只切钢网层以上的槽壁(让位以便取放 PCB),
            # 底层钢网面(PCB 支撑/锡膏印刷面)保持完整
            notch_union = shapely_union(notch_polys) if len(notch_polys) > 1 else notch_polys[0]
            ring_2d = ring_2d.difference(notch_union)
            if ring_2d.is_empty:
                raise RuntimeError("取放缺口把槽壁切空")
        if ring_2d.is_empty:
            raise RuntimeError("卡槽把外框切空")

        dark_geoms, clear_geoms, _, _ = _prepare_stencil_pads(p, side, pocket_poly)

        # 4. 分层 2D:钢网层 = 外框(含缺口) - 按序显影开孔 + 手动封孔。
        #    喇叭孔 = 两层(下半区放大/上半区原尺寸);直孔 = 单层。
        #    图像 LPC 已在开孔显影中处理;这里只并回最终手动封孔,
        #    且限定在外框内,不会向钢网边界之外添加材料。
        dark_union = shapely_union(dark_geoms) if dark_geoms else None
        clear_union = shapely_union(clear_geoms) if clear_geoms else None

        def _layer_2d(mask):
            g = frame_2d
            if mask is not None and not mask.is_empty:
                g = g.difference(mask)
                if g.is_empty:
                    return g
            if clear_union is not None and not clear_union.is_empty:
                g = g.union(clear_union.intersection(frame_2d))
            return g

        # 5. 3D 组装:分层挤出 + 环圈顶缘倒角(小实体)+ Compound 组合。
        pieces = []
        fast_layers = []   # 纯棱柱层 [(shapely geom, z0, z1)]:快速 STL 路径
        fast_solids = []   # 小实体(倒角环圈):OCC 网格化,百面级瞬时
        ring_h = total_h - pocket_bottom
        if ring_h > 0.001:
            pocket_half = max(abs(pocket_poly.bounds[2]), abs(pocket_poly.bounds[3]),
                              abs(pocket_poly.bounds[0]), abs(pocket_poly.bounds[1]))
            for s in _ocp_prisms([ring_2d], pocket_bottom, ring_h):
                cs = _chamfer_ring_arc(s, total_h, pocket_half)
                pieces.append(cs)
                fast_solids.append(cs)
        if pocket_bottom > 0.001:
            # 直孔:单层 2D(外框 - 显影开孔 + 手动封孔)一次挤出。
            # (喇叭孔见上方禁用说明)
            up_2d = _layer_2d(dark_union)
            if not up_2d.is_empty:
                pieces += _ocp_prisms([up_2d], 0.0, pocket_bottom)
                fast_layers.append((up_2d, 0.0, pocket_bottom))
        # 不做布尔融合:分层 prism 只在平面接触、接触面完全重合,直接
        # Compound 组合即可。Glue BOP 对"几千孔 × 两万面"实体融合要 15s+
        # (接触面边配对/平面分割),Compound 几何等价且瞬完成;STL 网格化
        # 按面独立进行、切片器对共面重合边完全兼容,3D 打印结果一致。
        if not pieces:
            raise RuntimeError("钢网分层组装失败")
        bld = BRep_Builder()
        comp = TopoDS_Compound()
        bld.MakeCompound(comp)
        for s in pieces:
            bld.Add(comp, s)
        part = bd.Part(comp)
        # 快速 STL 元数据:generate_to_file 用(体积校验失败自动回退 OCC);
        # STEP 导出与 OCC 兜底路径不受影响
        part._fast_stl = (fast_layers, fast_solids)

        return part

    try:
        return _build_full()
    except Exception as e:
        # 不能用无开孔外框冒充生成成功:让预览/导出显示失败,保留异常原因。
        if os.environ.get("JIG_DEBUG"):
            import traceback
            traceback.print_exc()
        raise RuntimeError(f"钢网生成失败，已停止生成以避免遗漏开孔: {e}") from e


# ---------------------------------------------------------------------------
# 导出与协议(不变)
# ---------------------------------------------------------------------------

def _build_flat_sheet(p, side, thickness):
    """Frameless stencil: one plain layer, like a metal sheet."""
    _, pocket_poly = _stencil_board_polys(p, side)
    dark, clear, _, _ = _prepare_stencil_pads(p, side, pocket_poly)
    sheet, dark, clear = _flat_sheet_layout(p, pocket_poly, dark, clear)
    layer = sheet.difference(shapely_union(dark)) if dark else sheet
    if clear:
        layer = layer.union(shapely_union(clear).intersection(sheet))
    solids = _ocp_prisms([layer], 0.0, thickness)
    if not solids:
        raise RuntimeError("无边框平片生成失败")
    builder = BRep_Builder()
    compound = TopoDS_Compound()
    builder.MakeCompound(compound)
    for solid in solids:
        builder.Add(compound, solid)
    part = bd.Part(compound)
    part._fast_stl = ([(layer, 0.0, thickness)], [])
    return part


def build_part(p, part_name):
    builders = {
        "base": build_base, "insert": build_insert, "cover": build_cover,
        # 双面钢网("stencil" 兼容旧调用 = 顶层)
        "stencil": build_stencil,
        "stencil_top": lambda p: build_stencil(p, "top"),
        "stencil_bottom": lambda p: build_stencil(p, "bottom"),
    }
    if part_name not in builders:
        raise ValueError(f"Unknown part: {part_name}. Use one of {list(builders)}")
    return builders[part_name](p)


# ---------------------------------------------------------------------------
# 快速 STL 导出(钢网纯棱柱层专用)
# ---------------------------------------------------------------------------

def _cap_tris_2d(g):
    """多边形(带内孔)平面三角化:(nodes(N,2), faces(M,3))。
    用 OCC 网格化单个平面 face(C++ Delaunay,几千内环亚秒级);
    face 为 FORWARD(+Z 法向)→ 三角形从 +Z 看是 CCW。"""
    from OCP.BRep import BRep_Tool
    face = _shapely_face(g, 0.0)
    if face is None:
        raise RuntimeError("cap face 构建失败")
    BRepMesh_IncrementalMesh(face, 0.1, False, 0.7, True)
    loc = TopLoc_Location()
    tri = BRep_Tool.Triangulation_s(face, loc)
    if tri is None:
        raise RuntimeError("cap face 网格化失败")
    import numpy as np
    n = tri.NbNodes()
    nodes = np.empty((n, 2), dtype=np.float64)
    for i in range(1, n + 1):
        p = tri.Node(i)
        nodes[i - 1] = (p.X(), p.Y())
    m = tri.NbTriangles()
    faces = np.empty((m, 3), dtype=np.int64)
    for i in range(1, m + 1):
        a, b, c = tri.Triangle(i).Get()
        faces[i - 1] = (a - 1, b - 1, c - 1)
    return nodes, faces


def _prism_tris(g, z0, z1):
    """棱柱(多边形挤出 z0→z1)→ 三角形 (N,3,3)(build 坐标,外向绕序)。
    顶/底面用 OCC 三角化(2 个面);孔壁在 numpy 里直接生成 —— 这是
    OCC 网格化整块的瓶颈(17k 孔壁面 × 0.2ms/面 ≈ 4s)。"""
    import numpy as np
    nodes, faces = _cap_tris_2d(g)
    m = len(faces)
    # 顶面(z1):CCW 原序(法向 +Z = 外向)
    top = np.empty((m, 3, 3), dtype=np.float64)
    for k in range(3):
        xy = nodes[faces[:, k]]
        top[:, k, 0] = xy[:, 0]
        top[:, k, 1] = xy[:, 1]
        top[:, k, 2] = z1
    # 底面(z0):绕序反转
    bot = top[:, ::-1, :].copy()
    bot[:, :, 2] = z0
    # 孔壁:外环 CCW / 内环 CW(orient 保证)→ 同一公式均为外法向
    walls = []
    for ring in [g.exterior, *g.interiors]:
        pts = np.asarray(_ring_coords(ring), dtype=np.float64)
        if len(pts) < 2:
            continue
        nxt = np.roll(pts, -1, axis=0)
        cnt = len(pts)
        a0 = np.column_stack([pts, np.full(cnt, z0)])
        b0 = np.column_stack([nxt, np.full(cnt, z0)])
        a1 = np.column_stack([pts, np.full(cnt, z1)])
        b1 = np.column_stack([nxt, np.full(cnt, z1)])
        walls.append(np.stack([a0, b0, b1], axis=1))
        walls.append(np.stack([a0, b1, a1], axis=1))
    return np.concatenate([top, bot] + walls)


def _occ_solid_tris(shape):
    """OCC 实体网格化 → 三角形 (N,3,3)(build 坐标)。小实体专用
    (环圈 ~百面);大实体会慢,走棱柱快速路径。"""
    from OCP.BRep import BRep_Tool
    from OCP.TopAbs import TopAbs_Orientation
    import numpy as np
    BRepMesh_IncrementalMesh(shape, 0.1, False, 0.7, True)
    out = []
    exp = TopExp_Explorer(shape, TopAbs_ShapeEnum.TopAbs_FACE)
    while exp.More():
        face = TopoDS.Face_s(exp.Current())
        loc = TopLoc_Location()
        tri = BRep_Tool.Triangulation_s(face, loc)
        if tri is not None:
            tf = loc.Transformation()
            rev = face.Orientation() == TopAbs_Orientation.TopAbs_REVERSED
            for i in range(1, tri.NbTriangles() + 1):
                a, b, c = tri.Triangle(i).Get()
                if rev:
                    b, c = c, b
                out.append((tri.Node(a).Transformed(tf).Coord(),
                            tri.Node(b).Transformed(tf).Coord(),
                            tri.Node(c).Transformed(tf).Coord()))
        exp.Next()
    return np.asarray(out, dtype=np.float64)


def _write_stl_fast(output, layers, occ_solids):
    """快速 STL:棱柱层直接生成三角形 + 小实体 OCC 网格化,一次写出。
    layers: [(shapely geom, z0, z1)];occ_solids: [OCC shape]。
    校验失败抛异常,调用方回退 OCC 全量路径。"""
    import struct
    import numpy as np
    chunks = []
    layer_vol = 0.0
    for geom, z0, z1 in layers:
        h = float(z1) - float(z0)
        polys = (list(geom.geoms) if geom.geom_type == "MultiPolygon"
                 else [geom])
        for g in polys:
            if g.geom_type == "Polygon" and g.area > 1e-9:
                chunks.append(_prism_tris(g, float(z0), float(z1)))
                layer_vol += g.area * h
    for s in occ_solids:
        chunks.append(_occ_solid_tris(s))
    if not chunks:
        raise RuntimeError("快速 STL 无三角形")
    tris = np.concatenate(chunks)
    # 绕序校验:外向绕序的封闭网格体积必为正;且不应小于棱柱层体积
    # (环圈等实体只会增加体积;缺口/开孔只减棱柱层自身)
    v0, v1, v2 = tris[:, 0], tris[:, 1], tris[:, 2]
    vol = np.einsum("ij,ij->i", v0, np.cross(v1, v2)).sum() / 6.0
    if vol <= 0 or vol < 0.5 * layer_vol:
        raise RuntimeError(f"快速 STL 体积校验失败: {vol:.1f} vs {layer_vol:.1f}")
    # build Z-up → STL/three.js Y-up:(x,y,z)→(x,z,-y)
    t = tris[:, :, [0, 2, 1]].copy()
    t[:, :, 2] *= -1.0
    n = len(t)
    rec = np.zeros(n, dtype=np.dtype(
        [("normal", "<f4", (3,)), ("verts", "<f4", (3, 3)), ("attr", "<u2")]))
    rec["normal"] = np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0])
    rec["verts"] = t
    with open(output, "wb") as f:
        f.write(b"mason fast-stl".ljust(80, b"\0"))
        f.write(struct.pack("<I", n))
        f.write(rec.tobytes())


def generate_to_file(params, part_name, output_path, fmt="stl", on_model=None):
    """生成单个部件并导出到 output_path(CLI 与 server 模式共用)"""
    part = build_part(params, part_name)
    if on_model is not None:
        on_model(part)

    output = Path(output_path)
    output.parent.mkdir(parents=True, exist_ok=True)

    if fmt == "stl":
        # 快速路径:钢网纯棱柱层(顶底面 OCC 三角化 + 孔壁 numpy 生成),
        # 千孔钢网比 OCC 全量网格化快 ~3x;校验失败回退 OCC 路径
        fast = getattr(part, "_fast_stl", None)
        if fast is not None:
            try:
                _write_stl_fast(output, *fast)
                return output
            except Exception:
                if os.environ.get("JIG_DEBUG"):
                    import traceback
                    traceback.print_exc()
        # OCC 原生路径(兜底 + 非钢网部件):
        # 旋转 Z-up → Y-up 用 O(1) 的 TopLoc_Location(bd.rotate 遍历
        # 变换全部几何,万级面要 1.3s;实测两者 STL 输出完全一致)
        trsf = gp_Trsf()
        trsf.SetRotation(gp_Ax1(gp_Pnt(0, 0, 0), gp_Dir(1, 0, 0)), -math.pi / 2)
        shape = part.wrapped
        shape.Move(TopLoc_Location(trsf))
        BRepMesh_IncrementalMesh(shape, 0.1, False, 0.7, True)
        writer = StlAPI_Writer()
        writer.ASCIIMode = False
        if not writer.Write(shape, str(output)):
            raise RuntimeError(f"STL 导出失败: {output}")
    else:
        # STEP:走 build123d(需 bd 对象,显式旋转)
        part = part.rotate(bd.Axis.X, -90)
        export_step(part, str(output))
    return output


class MetricsCache:
    """Retain at most three recent models for lazy stats, plus numeric results.

    Calculating OCC area/volume eagerly delays every preview; keep that work in
    the low-priority stats request. Models are never reused for further export.
    """
    def __init__(self, limit=8):
        from collections import OrderedDict
        self.values = OrderedDict()
        self.models = OrderedDict()
        self.limit = limit

    def key(self, params, part):
        return json.dumps([part, params], sort_keys=True, separators=(",", ":"))

    def get(self, key):
        value = self.values.get(key)
        if value is None and key in self.models:
            part = self.models.pop(key)
            value = (float(part.volume), float(part.area))
            self.put(key, *value)
        if value is not None:
            self.values.move_to_end(key)
        return value

    def remember_model(self, key, part):
        if key in self.values:
            return
        self.models[key] = part
        self.models.move_to_end(key)
        while len(self.models) > min(3, self.limit):
            self.models.popitem(last=False)

    def put(self, key, volume, area):
        self.models.pop(key, None)
        self.values[key] = (volume, area)
        self.values.move_to_end(key)
        while len(self.values) > self.limit:
            self.values.popitem(last=False)


def serve():
    """常驻服务模式:stdin 读 JSON 请求行,stdout 回 JSON 响应行。

    协议(每行一个 JSON 对象):
      请求  {"id": 1, "cmd": "ping"}
            {"id": 2, "cmd": "generate", "part": "base", "format": "stl", "params": {...}}
            {"id": 3, "cmd": "shutdown"}
      响应  {"id": 1, "ok": true, "pong": true}
            {"id": 2, "ok": true, "path": "C:/.../jig-xxx.stl"}
            {"id": 2, "ok": false, "error": "..."}

    stdin/stdout 固定 UTF-8,不随 Windows 系统语言或继承的终端编码变化。
    stdin 关闭(父进程退出)即自然退出。stderr 仅写日志,不参与协议。
    """
    import tempfile
    import uuid as _uuid
    # Rust sends and reads UTF-8 bytes. A GBK pipe can round-trip a JSON path
    # while writing the file under a different, mojibake directory on disk.
    for stream in (sys.stdin, sys.stdout):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors="strict")
    metrics = MetricsCache()

    def respond(obj):
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()

    print("[server] ready", file=sys.stderr)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        rid = None
        try:
            req = json.loads(line)
            rid = req.get("id")
            cmd = req.get("cmd")

            if cmd == "ping":
                respond({"id": rid, "ok": True, "pong": True})
            elif cmd == "generate":
                fmt = req.get("format", "stl")
                out = Path(req["output"]) if req.get("output") else Path(tempfile.gettempdir()) / f"jig-{_uuid.uuid4()}.{fmt}"
                key = metrics.key(req["params"], req["part"])
                try:
                    generate_to_file(req["params"], req["part"], out, fmt,
                                     lambda model: metrics.remember_model(key, model))
                except Exception:
                    try:
                        out.unlink(missing_ok=True)
                    except OSError:
                        # A directory or locked target cannot be removed; keep
                        # the original modeling/export error in the response.
                        pass
                    raise
                respond({"id": rid, "ok": True, "path": str(out)})
            elif cmd == "stats":
                # 体积/表面积(不写文件):供前端"打印信息卡"估算耗材克重
                key = metrics.key(req["params"], req["part"])
                result = metrics.get(key)
                if result is None:
                    _part = build_part(req["params"], req["part"])
                    result = (float(_part.volume), float(_part.area))
                    metrics.put(key, *result)
                respond({"id": rid, "ok": True,
                         "volume": result[0], "area": result[1]})
            elif cmd == "inspect_stencil":
                part = req.get("part")
                if part not in ("stencil_top", "stencil_bottom"):
                    raise ValueError("Inspection requires a stencil side")
                result = inspect_stencil(req["params"], "bottom" if part == "stencil_bottom" else "top")
                respond({"id": rid, "ok": True, "inspection": result})
            elif cmd == "validate_component_relief":
                result = validate_component_relief(req["params"])
                respond({"id": rid, "ok": True, "validation": result})
            elif cmd == "merge_component_relief":
                result = merge_component_relief(req["params"], req.get("gap", 1.0),
                                                req.get("selected_ids"))
                respond({"id": rid, "ok": True, "merge": result})
            elif cmd == "shutdown":
                respond({"id": rid, "ok": True})
                break
            else:
                respond({"id": rid, "ok": False, "error": f"unknown cmd: {cmd}"})
        except Exception as e:  # noqa: BLE001 - 协议层兜底,单请求失败不杀服务
            respond({"id": rid, "ok": False, "error": f"{type(e).__name__}: {e}"})
    print("[server] stdin closed, exiting", file=sys.stderr)


def main():
    parser = argparse.ArgumentParser(description="PCB 钢网夹具生成器")
    parser.add_argument("--input", help="JSON params 文件路径")
    parser.add_argument("--output", help="输出 STL/STEP 路径")
    parser.add_argument(
        "--part",
        choices=["base", "insert", "cover", "stencil",
                 "stencil_top", "stencil_bottom"],
        help="生成哪个部件",
    )
    parser.add_argument(
        "--format", default="stl", choices=["stl", "step"], help="输出格式"
    )
    parser.add_argument(
        "--server", action="store_true", help="常驻服务模式(stdin/stdout JSON 协议)"
    )
    args = parser.parse_args()

    if args.server:
        serve()
        return

    if not (args.input and args.output and args.part):
        parser.error("--input/--output/--part 为必填(或使用 --server)")

    with open(args.input, "r", encoding="utf-8") as f:
        params = json.load(f)

    if args.part in ("stencil", "stencil_top", "stencil_bottom"):
        n_top = len(params.get("stencil_pads_top", params.get("stencil_pads", [])))
        n_bot = len(params.get("stencil_pads_bottom", []))
        print(
            f"[info] part={args.part} format={args.format} "
            f"pcb={params['pcb_size_x']:.1f}x{params['pcb_size_y']:.1f} "
            f"stencil_t={params.get('stencil_thickness', 0)} "
            f"pads_top={n_top} pads_bottom={n_bot}",
            file=sys.stderr,
        )
    else:
        print(
            f"[info] part={args.part} format={args.format} "
            f"pcb={params['pcb_size_x']:.1f}x{params['pcb_size_y']:.1f} "
            f"jig={params['jig_size']:.0f} "
            f"outline_pts={len(params.get('pcb_outline_points', []))} "
            f"holes={len(params.get('pcb_outline_holes', []))}",
            file=sys.stderr,
        )

    output = generate_to_file(params, args.part, args.output, args.format)
    print(f"[ok] {output}", file=sys.stderr)


if __name__ == "__main__":
    main()
