/**
 * PCB 钢网夹具 - 全局配置 store(v2 结构)
 *
 * 单一状态源,所有参数都从这里读写,组件只读 + 调用 actions。
 * 与 Rust 后端的 ScadParams 结构对齐。
 */
import { defineStore } from "pinia";
import { computed, nextTick, ref, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import type { PadPolygon } from "../lib/gerber/pads";
import type { GerberFileDetails, GerberImportPayload } from "../composables/useGerberImportSession";
import type { GerberVariants, PanelMode } from "../lib/gerber/panel";
import { getPanelBoards, resolvePanelSelection } from "../lib/gerber/panel";
import { readPresetSettings } from "../lib/config-presets";
import { useParameterHistory } from "../composables/useParameterHistory";
import { setPadOverrides, setPadScales, type ApertureOverride, type PadSide } from "../lib/pad-overrides";
import { emptyReliefPlans, effectiveInsertHeight, materializeReliefDepths, type ComponentReliefPlans, type ComponentReliefRegion, type JigPrintSide } from '../lib/component-relief';
import { canonicalJigJob, isReversibleJig, isSeparateJig, jigConfigForSide, pickJigFixture, preferredJigSide, type JigFixturePair, type JigFixtureSettings, type JigTrayMode } from '../lib/jig-printing';
import { positioningPostLayout } from '../lib/positioning-post-layout';
import { activeBoardPlacement, emptyPlacementPlans, isValidPlacement, placedSlotHalfXY, sameStencilPlacement, sharedSlotProfile, sharedStencilSheetActive, stencilPlacementStatus, STENCIL_SIDES, type BoardPlacement, type StencilPlacementPlans } from '../lib/stencil-placement';

export type AppMode = "jig" | "stencil";

export interface AppConfig {
  // 工作模式
  appMode: AppMode;

  // PCB 参数
  pcbSizeX: number;
  pcbSizeY: number;
  pcbThickness: number;

  /** Board-specific second-side support. Plans are keyed by the face being printed. */
  componentReliefEnabled: boolean;
  jigPrintSide: JigPrintSide;
  jigTrayMode: JigTrayMode;
  jigFixtures: JigFixturePair | null;
  jigReversibleSettings: JigFixtureSettings | null;
  /** Default for newly drawn or automatically generated pockets (mm). */
  componentReliefDepth: number;
  componentReliefRegions: ComponentReliefPlans;
  /** Board-specific: the board is not centred on the stencil (jig mode). */
  stencilPlacementEnabled: boolean;
  /** One physical metal sheet carries both print faces. */
  stencilSharedSheet: boolean;
  /** Board position on the stencil per printing side, from a stencil photo or manual entry. */
  stencilPlacements: StencilPlacementPlans;

  // 钢网参数(夹具模式用:展示用;窗口由凸台推导)
  /** 钢网外缘长(X 向,mm)—— 与 stencilSizeY 一起决定矩形钢网外形 */
  stencilSizeX: number;
  /** 钢网外缘宽(Y 向,mm) */
  stencilSizeY: number;

  // PCB 钢网(一体式)参数
  /** 槽底钢网层厚度(mm,默认 0.3 / FDM) */
  stencilThickness: number;
  /** 焊盘开孔缩小百分比(0~50,默认 10) */
  padShrink: number;
  /** 钢网边框宽(PCB 到外框边缘,mm,默认 8) */
  stencilFrameWidth: number;
  /** 钢网外框圆角半径(mm,默认 3) */
  stencilCornerRadius: number;
  /** 钢网外框形状:outline=跟随板形 / rect=矩形 */
  stencilFrameShape: "outline" | "rect";
  /** 无边框平片:不带边框和卡槽,PCB 居中 */
  stencilFlatSheet: boolean;
  /** 平片长宽(mm),独立于夹具的 stencilSizeX/Y */
  flatSheetSizeX: number;
  flatSheetSizeY: number;
  /** PCB 卡槽间隙(PCB 到卡槽壁单边,mm,默认 0.2) */
  pocketClearance: number;
  /** 喇叭孔:刮刀面开孔放大百分比(100~115,100 = 关闭,默认 105) */
  stencilTaper: number;
  /** 密脚错排开关(相邻密脚焊盘隔位错开,减少连锡) */
  stencilStagger: boolean;
  /** 密脚判定阈值:焊盘中心间距小于该值(mm)视为密脚链 */
  stencilStaggerGap: number;
  /** 密脚错排偏移量(mm) */
  stencilStaggerOffset: number;
  /** 测试点过滤(默认开启):优先 X2 用途属性,否则按圆形、尺寸、孤立性及排列推测 */
  stencilFilterTestPoints: boolean;
  /** 测试点最大直径(mm):超过该值的圆焊盘不视为测试点 */
  stencilTestPointMaxDia: number;
  /** 测试点孤立距离(mm):该范围内有其他焊盘则不视为测试点 */
  stencilTestPointIsolation: number;
  /** 大孔开网格开关(大开口加十字网格条) */
  stencilGrid: boolean;
  /** 网格阈值:单边大于该值(mm)的开孔加网格 */
  stencilGridSize: number;
  /** 网格条宽(mm) */
  stencilGridBar: number;
  /** 顶层(Top Paste)焊盘多边形列表(锡膏层解析结果) */
  stencilPadsTop: PadPolygon[];
  /** 底层(Bottom Paste)焊盘多边形列表(锡膏层解析结果) */
  stencilPadsBottom: PadPolygon[];

  // 螺丝布局
  /** 周圈螺丝间距(B 面配置;0 = 关闭周圈孔) */
  screwSpacing: number;
  /** 周圈螺丝规格(机丝 GB/T 5277,GB/T 6170 六角螺母);切换后
   *  自动套用周圈螺丝标准孔径/螺母尺寸;角定位柱尺寸独立设置 */
  screwSpec: "M2.5" | "M3" | "M3.5" | "M4" | "M5";

  // 几何细节 (高级用户可调)
  baseHeight: number;
  topCoverHeight: number;
  pcbPocketClearance: number;
  /** PCB 插板总厚(默认 8mm,参考设计) */
  insertHeight: number;
  /** 凸台高度(其余为底板) —— 由 baseHeight 自动同步,与后端建模参数保持同步 */
  platterHeight: number;
  /** 凸台台阶宽(槽到凸台外缘) —— 派生值(两轴取小),由 stencilLip 决定,
   * 作为后端建模使用的派生值 */
  platterMargin: number;
  /** 矩形板凸台圆角半径 */
  platterCornerRadius: number;
  /** A/B 框窗口与凸台外缘之间的机械余量(mm,默认 0.5)—— 用户可调,
   * 让 A/B 框窗口比凸台稍大,留装配间隙;不参与物理约束 */
  windowGap: number;
  /** 钢网外缘压在凸台上的唇宽(mm) —— 用户调节(单条滑块,四边一致):
   *   凸台外再扩出 lip mm 才到钢网外缘,逐轴生效:
   *     platterHalfX = stencilSizeX/2 - lip,platterHalfY = stencilSizeY/2 - lip
   *   上限 = min(stencilSizeX/2 - slotHalfX, stencilSizeY/2 - slotHalfY),
   *   保证凸台不小于 PCB 槽(否则 PCB 悬空) */
  stencilLip: number;
  /** Legacy numeric on/off setting for the bottom eject hole (0 = off). */
  ejectSlotWidth: number;
  /** Requested bottom-hole diameter in mm; 0 preserves adaptive sizing. */
  ejectHoleDiameter: number;
  /** 取放缺口位置:up / down / left / right 任意组合(空数组 = 关闭) */
  pryNotchSides: Array<'up' | 'down' | 'left' | 'right'>;
  /** 取放缺口大小比例(0.5~1.5,1.0=默认) */
  pryNotchScale: number;
  /** Legacy field: four alignment-post outer diameter is cornerScrewD + 4mm. */
  cornerScrewD: number;
  /** 4 角定位柱与 A/B 面孔之间的径向间隙(mm,默认 0.225)
   *  FDM 打印需要较大间隙吸收打印误差;光固化/CNC 可减小到 0.1~0.2mm */
  postClearance: number;
  /** 周圈螺丝直径(M3.5) */
  periScrewD: number;
  /** 外缘圆角半径 */
  outerCornerRadius: number;
  /** B 面底座开六角螺母沉孔(机丝+螺母锁紧);关闭则只用自攻底孔 */
  useHexNut: boolean;
  /** M3 螺母对边距 (mm,GB/T 6170 默认 5.5) */
  nutAcrossFlats: number;
  /** M3 螺母厚度 (mm,默认 2.7) */
  nutHeight: number;
  /** 六角螺母槽单侧打印装配间隙(mm);槽对边 = 螺母对边 + 2×间隙 */
  nutPocketClearance: number;

  // 夹具整体尺寸 (正方形,按 5mm 步进,自动从窗口推导)
  jigSize: number;

  // Gerber 来源信息 (展示用)
  gerberFilename: string | null;
  /** 实际板框多边形点(已平移到以 bbox 中心为原点) */
  pcbOutlinePoints: Array<[number, number]>;
  /** 板框内孔轮廓(同 pcbOutlinePoints 坐标系;板内开槽的 PCB) */
  pcbOutlineHoles: Array<Array<[number, number]>>;

  // 拼版口径
  /** 建模口径:panel = 整版(含工艺边 / V-CUT 框) / single = 只做一块单板 */
  panelMode: PanelMode;
  /** 导入的 Gerber 是否识别为拼版(决定是否展示口径选择) */
  panelAvailable: boolean;
  /** 拼版阵列(仅由 %SR 声明时存在,展示用) */
  panelGrid: { nx: number; ny: number } | null;
  /** 混合拼版当前选中的子板索引(从 0 开始) */
  panelBoardIndex: number | null;
}

export const DEFAULT: AppConfig = {
  appMode: "jig",
  pcbSizeX: 50,
  pcbSizeY: 50,
  pcbThickness: 1.6,
  componentReliefEnabled: false,
  jigPrintSide: 'top',
  jigTrayMode: 'single',
  jigFixtures: null,
  jigReversibleSettings: null,
  componentReliefDepth: 3,
  componentReliefRegions: emptyReliefPlans(),
  stencilPlacementEnabled: false,
  stencilSharedSheet: false,
  stencilPlacements: emptyPlacementPlans(),
  stencilSizeX: 100,
  stencilSizeY: 100,
  stencilThickness: 0.3,
  padShrink: 0,
  stencilFrameWidth: 12,
  stencilCornerRadius: 3,
  stencilFrameShape: "outline",
  stencilFlatSheet: false,
  flatSheetSizeX: 100,
  flatSheetSizeY: 100,
  pocketClearance: 0.3,
  stencilTaper: 105,
  stencilStagger: false,
  stencilStaggerGap: 0.55,
  stencilStaggerOffset: 0.15,
  stencilFilterTestPoints: true,
  stencilTestPointMaxDia: 1.9,
  stencilTestPointIsolation: 1.5,
  stencilGrid: false,
  stencilGridSize: 2.0,
  stencilGridBar: 0.5,
  stencilPadsTop: [],
  stencilPadsBottom: [],
  screwSpacing: 40,
  screwSpec: "M3",
  baseHeight: 4,
  topCoverHeight: 4,
  pcbPocketClearance: 0.2,
  insertHeight: 8,
  platterHeight: 4,
  platterMargin: 5,
  platterCornerRadius: 4.5,
  windowGap: 0.5,
  /** 默认 lip 占 lipMax 上界 60%:钢网 100×100、板 50×50 → lipMax=25,
   * 默认 lip=15(60%)→ 凸台半宽 35mm,窗口=35+0.5=35.5mm。
   * 视觉上凸台有明显"托架台阶",凸台外缘 vs 钢网外缘对比一目了然。*/
  stencilLip: 15,
  ejectSlotWidth: 22,
  ejectHoleDiameter: 0,
  pryNotchSides: ['down'],
  pryNotchScale: 1.0,
  cornerScrewD: 5,
  postClearance: 0.225,
  periScrewD: 3.2,
  outerCornerRadius: 5,
  useHexNut: true,
  nutAcrossFlats: 5.5,
  nutHeight: 2.4,
  nutPocketClearance: 0.2,
  // 自动推导(computeJigSize,5mm 步进):钢网 100 → 角部孔位下限 131.4 → 135
  jigSize: 135,
  gerberFilename: null,
  pcbOutlinePoints: [],
  pcbOutlineHoles: [],
  panelMode: "panel",
  panelAvailable: false,
  panelGrid: null,
  panelBoardIndex: null,
};

/**
 * 螺丝规格 → 标准孔径 / 螺母对边 / 螺母厚度
 * 数据源:GB/T 5277-1985(机丝过孔)、GB/T 6170-2000(1 型六角螺母)
 * 周圈孔用 clearance 孔(Ø = 螺距 + 0.2~0.3),方便机丝穿过,
 * 机丝锁紧后底面用六角螺母反沉孔固定(不直接拧入塑料)。
 */
export const SCREW_SPECS = {
  "M2.5": { holeD: 2.7, nutAcross: 4.5, nutHeight: 2.0 },
  "M3":   { holeD: 3.2, nutAcross: 5.5, nutHeight: 2.4 },
  "M3.5": { holeD: 3.7, nutAcross: 6.0, nutHeight: 2.8 },
  "M4":   { holeD: 4.3, nutAcross: 7.0, nutHeight: 3.2 },
  "M5":   { holeD: 5.3, nutAcross: 8.0, nutHeight: 4.7 },
} as const;

export type ScrewSpec = keyof typeof SCREW_SPECS;

/** 结构预设:常用组装方案,一键套用。仅覆盖螺丝/结构高度类参数,
 * 不碰 PCB 尺寸、钢网尺寸、焊盘、板框(这些由 Gerber 导入决定),
 * 派生值(jigSize / platterHeight / 螺母尺寸)由现有 watch 自动联动。 */
export interface StructurePreset {
  id: string;
  /** i18n 键(短标签) */
  label: string;
  apply: {
    screwSpec: ScrewSpec;
    screwSpacing: number;
    baseHeight: number;
    topCoverHeight: number;
    insertHeight: number;
    useHexNut: boolean;
  };
}

export const STRUCTURE_PRESETS: StructurePreset[] = [
  {
    id: "standard",
    label: "config.presetStandard",
    apply: { screwSpec: "M3", screwSpacing: 40, baseHeight: 4, topCoverHeight: 4, insertHeight: 8, useHexNut: true },
  },
  {
    id: "light",
    label: "config.presetLight",
    apply: { screwSpec: "M2.5", screwSpacing: 30, baseHeight: 3, topCoverHeight: 3, insertHeight: 6, useHexNut: true },
  },
  {
    id: "heavy",
    label: "config.presetHeavy",
    apply: { screwSpec: "M4", screwSpacing: 50, baseHeight: 5, topCoverHeight: 5, insertHeight: 10, useHexNut: true },
  },
];

/** PCB 槽半宽(X/Y 两轴,与 Python get_polys 同源)
 *  A board placed off the stencil centre reports its reach from the jig centre,
 *  matching Python slot_half_extents: the platter stays centred and must contain it. */
export function slotHalfXY(c: AppConfig): { hx: number; hy: number } {
  const placed = c.appMode === 'jig' ? placedSlotHalfXY(c) : null;
  if (placed) return placed;
  return {
    hx: c.pcbSizeX / 2 + c.pcbPocketClearance,
    hy: c.pcbSizeY / 2 + c.pcbPocketClearance,
  };
}

/** 唇宽上限:凸台每轴都不能小于 PCB 槽(否则 PCB 悬空)
 *   唇宽对四边一致 → 上限取两轴中更紧的一侧 */
export function stencilLipMax(c: AppConfig): number {
  const { hx, hy } = slotHalfXY(c);
  return Math.max(0, Math.min(c.stencilSizeX / 2 - hx, c.stencilSizeY / 2 - hy) - sharedSlotProfile(c).rim);
}

/** 凸台半宽(X/Y 两轴):钢网外缘内缩一个唇宽,且不得小于 PCB 槽 */
export function platterHalfXY(c: AppConfig): { hx: number; hy: number } {
  const { hx, hy } = slotHalfXY(c);
  const lip = c.stencilLip ?? 0;
  const rim = sharedSlotProfile(c).rim;
  return {
    hx: Math.max(c.stencilSizeX / 2 - lip, hx + rim),
    hy: Math.max(c.stencilSizeY / 2 - lip, hy + rim),
  };
}

/** 派生窗口 x/y 半宽(与 Python get_polys 一致,bbox 近似异形板)
 *
 * 物理约束链(自上而下):
 *   jig 螺丝带  ⊃  螺丝孔(jig/2 - 10 圆心) ——
 *   A/B 框窗口(机械余量)  ⊃  凸台(盖住钢网外缘)  ⊃  PCB 槽
 * 即:螺丝夹紧 A/B 框 —— A/B 框窗口比凸台稍大(windowGap,机械余量)
 * 压在钢网外缘上,凸台比 PCB 每边宽出一个唇宽(stencilLip),再托住钢网。
 *
 * 数学链(逐轴):
 *   slot_half   = pcb/2 + clearance
 *   platter_half = max(stencil_half - lip, slot_half)   # 唇宽四边一致
 *   window_half  = platter_half + windowGap
 * 钢网/凸台/窗口均为矩形,底板(jigSize)仍为正方形(按两轴取大)。 */
export function windowHalfXY(c: AppConfig): { hx: number; hy: number } {
  const windowGap = c.windowGap ?? 0.5;
  const p = platterHalfXY(c);
  return { hx: p.hx + windowGap, hy: p.hy + windowGap };
}

/**
 * 凸台半宽(取两轴较大值,用于夹具边长/角柱约束这类正方形判据)
 * 与 Python `plater_radius` 完全同源。
 */
export function platterHalfFor(c: AppConfig): number {
  const { hx, hy } = platterHalfXY(c);
  return Math.max(hx, hy);
}

/** 窗口最大半宽(方形近似,用于 jig 尺寸推导/角定位柱钳位) */
export function windowHalf(c: AppConfig): number {
  const { hx, hy } = windowHalfXY(c);
  return Math.max(hx, hy);
}

/** Same positioning-post coordinates and fit limits for sizing, warnings and SVG. */
export function positioningPostLayoutFor(c: AppConfig) {
  return positioningPostLayout({ jigSize: c.jigSize, windowHalf: windowHalf(c),
    platterHalf: platterHalfFor(c), postDiameter: (c.cornerScrewD ?? 5) + 4,
    postClearance: c.postClearance ?? DEFAULT.postClearance,
    outerCornerRadius: c.outerCornerRadius ?? 5, platterCornerRadius: c.platterCornerRadius ?? 4.5 });
}

/**
 * 派生 platterMargin(建模派生字段):等于有效台阶宽
 *   = 两轴凸台半宽 - 对应槽半宽 的较小值
 * 与 Python plater_radius 的 margin_eff 同源
 * @deprecated platterMargin 已是派生展示字段,由 watch 自动写入;不再建议组件直接读
 */
export function effectivePlatterMargin(c: AppConfig): number {
  const slot = slotHalfXY(c);
  const p = platterHalfXY(c);
  return Math.max(0, Math.min(p.hx - slot.hx, p.hy - slot.hy));
}

/**
 * 按 5mm 步进计算最小容纳尺寸
 * 输入:窗口 + 周圈孔带 + 边框(与 compute_perimeter_screw_positions 的 limit 一致)
 */
/**
 * 自动推荐夹具边长 —— 由两个独立约束取大,5mm 步进取整:
 *
 *   约束 A · 窗口容纳:
 *     jig/2 ≥ win + 14
 *     → jig ≥ 2*win + 28
 *     (win 到螺丝圆心 4mm + 螺丝圆心到外缘 10mm + 螺丝外缘结构保护 14mm)
 *     这是 screwPositions bandX = max(jig/2-10, win+4) 的临界点:
 *     当 jig ≥ 2*win+28,螺丝靠外缘排列;小于则贴窗口 → 不可再小
 *
 *   约束 B · 结构边:
 *     jig ≥ stencil + 20
 *     (每边 10mm 留给 A/B 盖板完整压住钢网四边)
 *
 *   约束 C · 4 角定位柱不撞凸台:
 *     凸台是圆角矩形 R=corner_radius,4 角定位柱圆心(s,s)沿对角线
 *     必须落在凸台圆角面外(留 r_post 余量)且在窗口轴向壁外(留 r_hole)
 *     —— 否则 insert 上的 post 圆柱面侵入凸台圆角面,base/cover 上的
 *     孔与窗口壁相交(几何不可成形)。
 *     推导(沿对角线方向最紧约束):
 *       s_post ≥ platter_half + r_post/√2 - r_corner·(1 - 1/√2)
 *       s_post ≤ jig/2 - (r_outer + r_post + 1)
 *       s_post ≥ win + r_hole
 *       → jig ≥ 2·(platter_half + r_post/√2 - r_corner·(1 - 1/√2)
 *                  + r_outer + r_post + 1)
 *       → jig ≥ 2·(win + r_hole + r_outer + r_post + 1)
 *     取大
 *
 * 注:孔带末端内收 14mm(limit = jig/2-14)由 screwPositions 内部自动适配,
 * 角定位柱让位(jig/2 - (r_outer+r_post+1))落在 jig/2-14 内,自动兼容。
 */
/** 钢网夹紧下限:A/B 盖(=底板,同 jigSize)要夹住钢网四边,
 * 且钢网外缘必须落在周圈螺丝孔(圆心距外缘 10mm)的内侧、不碰孔壁:
 *   jig/2 ≥ stencilHalf + 10(螺丝圆心) + periScrewD/2(孔半径) + 1.5(净距)
 *   → jig ≥ stencilSize + 20 + periScrewD + 3
 * 矩形钢网取长边;底板与 A/B 盖同尺寸,同一约束。
 */
export function stencilClampFloor(c: AppConfig): number {
  return (
    Math.max(c.stencilSizeX, c.stencilSizeY) +
    20 +
    (c.periScrewD ?? 3.2) +
    3
  );
}

function computeJigSize(c: AppConfig): number {
  const minimum = Math.max(stencilClampFloor(c), 2 * windowHalf(c) + 28, positioningPostLayoutFor(c).minimumJigSize);
  return Math.max(60, Math.ceil(minimum / 5) * 5);
}

export const useConfigStore = defineStore("config", () => {
  const config = ref<AppConfig>(JSON.parse(JSON.stringify(DEFAULT)));
  let restoringParameters = false;
  let switchingFixture = false;
  let fixtureProjection: JigFixtureSettings | undefined;
  function showFixture(settings: JigFixtureSettings) {
    const projection = { ...settings, pryNotchSides: [...settings.pryNotchSides] };
    fixtureProjection = projection;
    Object.assign(config.value, projection);
    void nextTick(() => { if (fixtureProjection === projection) fixtureProjection = undefined; });
  }
  function configForJigSide(side: JigPrintSide) { return jigConfigForSide(config.value, side); }
  const stencilPlacementDrafts = ref<StencilPlacementPlans>(emptyPlacementPlans());
  const stencilPlacementSourceRevision = ref(0);
  type PlacementContext = readonly [width: number, height: number, shared: boolean, fixture?: JigPrintSide, reversible?: boolean];
  type PlacementState = { confirmed: StencilPlacementPlans; drafts: StencilPlacementPlans };
  // Only inactive contexts are retained, for this board/scope and app session.
  const retainedPlacementStates = new Map<string, PlacementState>();
  const placementContext = (): PlacementContext => {
    const c = config.value;
    return [c.stencilSizeX, c.stencilSizeY, c.stencilSharedSheet,
      isSeparateJig(c) ? c.jigPrintSide : undefined, isReversibleJig(c)];
  };
  function placementContextKey([width, height, shared, fixture, reversible]: PlacementContext) {
    return Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0
      ? `${fixture ?? (reversible ? 'reversible' : shared ? 'shared' : 'single')}:${width}:${height}` : null;
  }
  const copyPoses = (plans: StencilPlacementPlans): StencilPlacementPlans => ({
    top: isValidPlacement(plans.top) ? { ...plans.top } : null,
    bottom: isValidPlacement(plans.bottom) ? { ...plans.bottom } : null,
  });
  const hasPoses = (plans: StencilPlacementPlans) => !!(plans.top || plans.bottom);
  function retainPlacementState(key: string | null, state: PlacementState) {
    if (!key) return;
    retainedPlacementStates.delete(key);
    if (!hasPoses(state.confirmed) && !hasPoses(state.drafts)) return;
    retainedPlacementStates.set(key, state);
    if (retainedPlacementStates.size > 24) {
      const oldest = retainedPlacementStates.keys().next();
      if (!oldest.done) retainedPlacementStates.delete(oldest.value);
    }
  }
  function takePlacementState(key: string | null): PlacementState | undefined {
    if (!key) return undefined;
    const state = retainedPlacementStates.get(key);
    retainedPlacementStates.delete(key);
    return state;
  }
  const stencilPlacementHasDrafts = computed(() => sharedStencilSheetActive(config.value)
    && !!(stencilPlacementDrafts.value.top || stencilPlacementDrafts.value.bottom));
  const historyEpoch = ref(0);
  // Session-only review, shared by the sidebar and every export format.
  // Never reuse an acknowledgement from a different board.
  const commonStencilSizeReviewed = ref(false);
  const fixtureSizeReviews = ref<Record<JigPrintSide, boolean>>({ top: false, bottom: false });
  function isStencilSizeReviewedFor(side: JigPrintSide) {
    return isSeparateJig(config.value) ? fixtureSizeReviews.value[side] : commonStencilSizeReviewed.value;
  }
  const stencilSizeReviewed = computed(() => isStencilSizeReviewedFor(config.value.jigPrintSide));
  const allJigStencilSizesReviewed = computed(() => isSeparateJig(config.value)
    ? fixtureSizeReviews.value.top && fixtureSizeReviews.value.bottom : commonStencilSizeReviewed.value);
  const stencilSizeReviewRevision = ref(0);
  const gerberOutlineSource = ref<'gerber' | 'pads-bounds' | null>(null);
  const gerberImporting = ref(false);
  const gerberOutlineFallbackReason = ref<'missing' | 'invalid' | null>(null);
  const outlineEstimateReviewed = ref(false);
  const outlineReviewRevision = ref(0);
  function invalidateOutlineReview() {
    outlineEstimateReviewed.value = false;
    outlineReviewRevision.value++;
  }
  function confirmOutlineEstimateReview(revision = outlineReviewRevision.value) {
    if (revision !== outlineReviewRevision.value || gerberOutlineSource.value !== 'pads-bounds') return false;
    outlineEstimateReviewed.value = true;
    return true;
  }
  watch(() => [config.value.gerberFilename, config.value.pcbOutlinePoints, config.value.pcbOutlineHoles,
    config.value.pcbSizeX, config.value.pcbSizeY, config.value.panelMode, config.value.panelBoardIndex,
    config.value.appMode, gerberOutlineSource.value], invalidateOutlineReview, { flush: 'sync' });
  function invalidateStencilSizeReview(all = false) {
    if (all || !isSeparateJig(config.value)) commonStencilSizeReviewed.value = false;
    if (all) fixtureSizeReviews.value = { top: false, bottom: false };
    else if (isSeparateJig(config.value)) fixtureSizeReviews.value[config.value.jigPrintSide] = false;
    stencilSizeReviewRevision.value++;
  }
  function confirmStencilSizeReview(revision = stencilSizeReviewRevision.value, side = config.value.jigPrintSide) {
    if (revision !== stencilSizeReviewRevision.value) return false;
    if (isSeparateJig(config.value)) fixtureSizeReviews.value[side] = true;
    else commonStencilSizeReviewed.value = true;
    return true;
  }
  watch(() => [config.value.gerberFilename, config.value.pcbOutlinePoints], () => invalidateStencilSizeReview(true), { flush: 'sync' });
  watch(() => [config.value.stencilSizeX, config.value.stencilSizeY], () => {
    if (!switchingFixture) invalidateStencilSizeReview();
  }, { flush: 'sync' });

  // PCB dimensions are shared; refresh inactive fixture defaults and their derived
  // geometry too, without applying one fixture’s clamp and hardware settings to the other.
  watch(() => [config.value.pcbSizeX, config.value.pcbSizeY], () => {
    const c = config.value;
    if (restoringParameters || !isSeparateJig(c) || !c.jigFixtures) return;
    const side = c.jigPrintSide === 'top' ? 'bottom' : 'top';
    const peer = configForJigSide(side);
    if (!peer.stencilPlacementEnabled) {
      if (peer.stencilSizeX < peer.pcbSizeX + .1) peer.stencilSizeX = Math.ceil((peer.pcbSizeX + 20) / 10) * 10;
      if (peer.stencilSizeY < peer.pcbSizeY + .1) peer.stencilSizeY = Math.ceil((peer.pcbSizeY + 20) / 10) * 10;
    }
    if (peer.stencilSizeX !== c.jigFixtures[side].stencilSizeX || peer.stencilSizeY !== c.jigFixtures[side].stencilSizeY) {
      fixtureSizeReviews.value[side] = false;
      stencilSizeReviewRevision.value++;
    }
    peer.stencilLip = Math.max(0, Math.min(stencilLipMax(peer), peer.stencilLip));
    peer.platterMargin = effectivePlatterMargin(peer);
    peer.jigSize = computeJigSize(peer);
    c.jigFixtures = { ...c.jigFixtures, [side]: pickJigFixture(peer) };
  });

  // 派生:周圈螺丝位置(与 Python compute_perimeter_screw_positions 同算法)
  // 孔带靠外:螺丝圆心距外缘 10mm,窗口→螺丝的内侧带完整留给钢网夹紧;
  // 行/列末端内收(jig/2-14)让位 4 角定位柱孔
  const screwPositions = computed(() => {
    const c = config.value;
    const positions: Array<[number, number]> = [];
    if (c.screwSpacing <= 0) return positions;

    const { hx, hy } = windowHalfXY(c);
    const bandX = Math.max(c.jigSize / 2 - 10, hx + 4);
    const bandY = Math.max(c.jigSize / 2 - 10, hy + 4);
    const limit = c.jigSize / 2 - 14;
    if (limit < c.screwSpacing) {
      // 小夹具:每边只放中点一颗
      if (limit > 0) {
        positions.push([0, bandY], [0, -bandY], [bandX, 0], [-bandX, 0]);
      }
      return positions;
    }
    const n = Math.floor(limit / c.screwSpacing);
    const seen = new Set<string>();
    for (let i = -n; i <= n; i++) {
      const cc = i * c.screwSpacing;
      if (Math.abs(cc) > limit) continue;
      for (const [x, y] of [
        [cc, bandY], [cc, -bandY], [bandX, cc], [-bandX, cc],
      ] as Array<[number, number]>) {
        const key = `${x.toFixed(3)},${y.toFixed(3)}`;
        if (!seen.has(key)) {
          seen.add(key);
          positions.push([x, y]);
        }
      }
    }
    return positions;
  });

  // A pose is tied to a physical size and arrangement, not to other settings.
  // Changing either makes an unconfirmed context; returning to an exact
  // earlier context can reuse it without confusing it with another sheet.
  watch(placementContext, (current, previous) => {
    if (restoringParameters || switchingFixture) return;
    const incoming = placementContextKey(current), outgoing = placementContextKey(previous);
    if (incoming === outgoing) return;
    const c = config.value;
    const confirmed = copyPoses(c.stencilPlacements);
    const fixture = current[3];
    if (fixture) {
      // Resizing one fixture only invalidates that face's own sheet pose.
      const retained = takePlacementState(incoming);
      retainPlacementState(outgoing, { confirmed: { ...emptyPlacementPlans(), [fixture]: confirmed[fixture] }, drafts: emptyPlacementPlans() });
      c.stencilPlacements = { ...c.stencilPlacements, [fixture]: retained?.confirmed[fixture] ?? null };
      return;
    }
    retainPlacementState(outgoing, { confirmed, drafts: copyPoses(stencilPlacementDrafts.value) });
    const retained = takePlacementState(incoming);
    const fromSingle = current[2] && !previous[2] && current[0] === previous[0] && current[1] === previous[1];
    c.stencilPlacements = retained?.confirmed ?? emptyPlacementPlans();
    const source = previous[3] && c.jigFixtures
      ? STENCIL_SIDES.reduce((poses, side) => {
        const settings = side === previous[3] ? c : c.jigFixtures![side];
        if (settings.stencilSizeX === current[0] && settings.stencilSizeY === current[1]) poses[side] = confirmed[side];
        return poses;
      }, emptyPlacementPlans()) : confirmed;
    stencilPlacementDrafts.value = retained?.drafts ?? (fromSingle ? source : emptyPlacementPlans());
  }, { flush: 'sync' });

  // 板子/钢网尺寸变化 → 自动钳制到下界:
  //   - 钢网任一轴 < 该轴板边 + 0.1 时,自动推荐 = 该轴板边 + 20(10mm 步进)
  //     —— 避免空值/默认值 0 让后续推导失真
  //   - stencilLip:钳到 [0, stencilLipMax](唇宽四边一致,上限取更紧的一轴)
  //   - platterMargin:派生写入 = effectivePlatterMargin(建模派生字段)
  //   - jigSize:按 5mm 步进取整(窗口 + 螺丝带 + 外缘)
  // 触发依赖:pcb/stencil/lip/windowGap 任一变化都重算(下界同步联动)
  watch(
    () => [
      config.value.pcbSizeX,
      config.value.pcbSizeY,
      config.value.pcbPocketClearance,
      config.value.stencilSizeX,
      config.value.stencilSizeY,
      config.value.stencilLip,
      config.value.windowGap,
      config.value.stencilPlacementEnabled,
      config.value.stencilSharedSheet,
      config.value.stencilPlacements,
      config.value.jigPrintSide,
      config.value.jigTrayMode,
      config.value.pcbOutlinePoints,
      config.value.baseHeight,
      config.value.topCoverHeight,
      // 周圈螺丝与角定位柱尺寸影响夹紧下限/角柱约束,变化时重算 jigSize
      config.value.periScrewD,
      config.value.cornerScrewD,
      config.value.postClearance,
      config.value.outerCornerRadius,
      config.value.platterCornerRadius,
    ],
    () => {
      if (restoringParameters) return;
      const c = config.value;
      if (fixtureProjection && c.stencilSizeX === fixtureProjection.stencilSizeX && c.stencilSizeY === fixtureProjection.stencilSizeY
        && c.stencilLip === fixtureProjection.stencilLip) return;
      if (!c.stencilPlacementEnabled && c.stencilSizeX < c.pcbSizeX + 0.1) {
        c.stencilSizeX = Math.ceil((c.pcbSizeX + 20) / 10) * 10;
      }
      if (!c.stencilPlacementEnabled && c.stencilSizeY < c.pcbSizeY + 0.1) {
        c.stencilSizeY = Math.ceil((c.pcbSizeY + 20) / 10) * 10;
      }
      // 唇宽四边一致:上限由更紧的一轴决定(凸台每轴都不能小于 PCB 槽)
      c.stencilLip = Math.max(0, Math.min(stencilLipMax(c), c.stencilLip ?? 0));
      // platterMargin 派生写入(建模派生值)
      c.platterMargin = effectivePlatterMargin(c);
      c.jigSize = computeJigSize(c);
    },
    { immediate: true }
  );

  // 监听窗口相关参数变化,自动重算 jig 尺寸(正方形)
  watch(
    () => [
      config.value.pcbSizeX,
      config.value.pcbSizeY,
      config.value.stencilSizeX,
      config.value.stencilSizeY,
      config.value.stencilLip,
      config.value.windowGap,
      config.value.stencilPlacementEnabled,
      config.value.stencilSharedSheet,
      config.value.stencilPlacements,
      config.value.jigPrintSide,
    ],
    () => {
      if (restoringParameters || fixtureProjection) return;
      config.value.jigSize = computeJigSize(config.value);
    }
  );

  // 凸台高度 ≡ 底座板厚:B 面翻转装配时凸台套进底座窗口,
  // 两者相等才能让底座顶面与 PCB B 面齐平 → 钢网零间隙贴住板子
  watch(
    () => config.value.baseHeight,
    (h) => {
      if (restoringParameters) return;
      config.value.platterHeight = h;
    },
    { immediate: true }
  );

  // 螺丝规格 → 周圈孔径 / 螺母尺寸(单向联动:换规格时覆写三个高级参数,
  // 用户后续改回规格或手动改高级参数都不会被反向覆盖)
  watch(
    () => config.value.screwSpec,
    (spec) => {
      if (restoringParameters || fixtureProjection?.screwSpec === spec) return;
      const s = SCREW_SPECS[spec as ScrewSpec];
      if (!s) return;
      config.value.periScrewD = s.holeD;
      config.value.nutAcrossFlats = s.nutAcross;
      config.value.nutHeight = s.nutHeight;
    },
    { immediate: true }
  );

  // 参数校验:非阻塞警告(key 为 i18n 键,组件层负责展示)
  const warnings = computed(() => {
    const c = config.value;
    const list: Array<{ key: string; params?: Record<string, number | string> }> = [];
    const win = windowHalf(c);

    // 钢网必须盖住整块板子,且窗口外留出盖板压紧边
    // (盖板窗口 = 板 + 4mm,钢网每边至少再宽 2mm 才压得住 → 板 + 8mm)
    // 矩形钢网逐轴判定,报出缺口最大的那一轴
    const stencilShortX = c.pcbSizeX + 8 - c.stencilSizeX;
    const stencilShortY = c.pcbSizeY + 8 - c.stencilSizeY;
    if (!activeBoardPlacement(c) && !sharedStencilSheetActive(c) && (stencilShortX > 0.01 || stencilShortY > 0.01)) {
      const shortSide = stencilShortX >= stencilShortY ? "X" : "Y";
      const shortVal = shortSide === "X" ? c.stencilSizeX : c.stencilSizeY;
      const shortNeed = (shortSide === "X" ? c.pcbSizeX : c.pcbSizeY) + 8;
      list.push({
        key: "config.warnings.stencilTooSmall",
        params: { s: shortVal, n: shortNeed, axis: shortSide },
      });
    }

    const placement = stencilPlacementStatus(c);
    if (placement === 'off-sheet') list.push({ key: 'placement.offSheet' });
    if (placement === 'not-enough-grip') list.push({ key: 'placement.notEnoughGrip' });

    // 夹具必须能夹住钢网:钢网外缘落在周圈螺丝孔内侧且不碰孔壁
    // (A/B 盖与底板同尺寸,同一约束)
    if (c.jigSize < stencilClampFloor(c)) {
      list.push({
        key: "config.warnings.jigLTstencil",
        params: {
          j: c.jigSize,
          s: Math.max(c.stencilSizeX, c.stencilSizeY),
          n: Math.ceil(stencilClampFloor(c) / 5) * 5,
        },
      });
    }

    // PCB 必须放得进夹具(窗口 + 周圈孔带 + 外缘):
    //   约束 band = max(jig/2 - 10, win_half + 4) —— 周圈孔带靠外时距外缘 10mm;
    //   要让周圈孔带真正靠外(band = jig/2-10,不贴窗口),需 jig/2-10 ≥ win_half+4
    //   → jig ≥ 2*win + 28(窗口到螺丝圆心 4mm + 螺丝圆心到外缘 10mm +
    //     螺丝外缘结构保护 14mm = 4 + 10 + 14,与 Python
    //     compute_perimeter_screw_positions 的 band/limit 同源)
    if (2 * win + 28 > c.jigSize + 0.01) {
      list.push({
        key: "config.warnings.jigTooSmall",
        params: { j: Math.ceil((2 * win + 28) / 5) * 5 },
      });
    }
    // 凸台高度:至少 2mm 台阶面压钢网,槽深后还要剩壁
    if (c.platterHeight < c.pcbThickness + 1.0) {
      list.push({
        key: "config.warnings.platterTooThin",
        params: { h: c.platterHeight, n: c.pcbThickness + 1.0 },
      });
    }
    // 插板总厚必须大于凸台高
    if (effectiveInsertHeight(c) <= c.platterHeight) {
      list.push({
        key: "config.warnings.insertLTplatter",
        params: { i: effectiveInsertHeight(c), p: c.platterHeight },
      });
    }
    // 顶盖沉孔深 2mm,盖太薄会穿透
    if (c.topCoverHeight < 3.0) {
      list.push({
        key: "config.warnings.coverTooThin",
        params: { h: c.topCoverHeight },
      });
    }
    // 凸台台阶太窄压不住钢网
    if (c.platterMargin < 1.5 && !sharedSlotProfile(c).compact) {
      list.push({
        key: "config.warnings.marginTooSmall",
        params: { m: c.platterMargin },
      });
    }
    // 实际孔半径与外缘/凸台约束无共同可用位置时才提醒。
    if (!positioningPostLayoutFor(c).fits) {
      list.push({ key: "config.warnings.cornerScrewOutside" });
    }
    // —— 打印可行性(FDM 物理极限,stencil 模式专属) ——
    // 钢网外框太薄:FDM 薄壁(<1mm)打印脆弱易断
    if (c.appMode === "stencil" && !c.stencilFlatSheet && c.stencilFrameWidth < 1.0) {
      list.push({
        key: "config.warnings.frameTooThin",
        params: { w: c.stencilFrameWidth },
      });
    }
    // 网格条太细:低于 FDM 最小线宽(0.4 喷嘴约 0.4mm)
    if (c.appMode === "stencil" && c.stencilGrid && c.stencilGridBar < 0.5) {
      list.push({
        key: "config.warnings.gridBarTooThin",
        params: { b: c.stencilGridBar },
      });
    }
    return list;
  });

  // Actions

  /** 当前导入文件的整版与子板几何，用于切换预览和同步开孔选择。 */
  const gerberVariants = ref<GerberVariants | null>(null);
  const gerberSourceFilename = ref<string | null>(null);
  const gerberFileDetails = ref<GerberFileDetails | null>(null);
  const panelBoards = computed(() => config.value.panelAvailable && gerberVariants.value ? getPanelBoards(gerberVariants.value) : []);
  const panelOverview = computed(() => gerberVariants.value?.panel);
  const selectedPanelBoard = computed(() => gerberVariants.value
    ? resolvePanelSelection(gerberVariants.value, config.value.panelMode, config.value.panelBoardIndex).index ?? 0 : 0);

  /** Apply manufacturing settings without replacing the imported board or letting
   * screwSpec's queued watcher overwrite saved custom hole/nut dimensions. */
  async function applyUserSettings(raw: unknown) {
    const settings = readPresetSettings(raw, DEFAULT);
    history.breakGroup();
    if (settings.componentReliefDepth !== config.value.componentReliefDepth) {
      materializeActiveReliefDepths();
    }
    restoringParameters = true;
    try {
      Object.assign(config.value, settings);
      const c = config.value;
      c.platterHeight = c.baseHeight;
      c.stencilLip = Math.max(0, Math.min(stencilLipMax(c), c.stencilLip));
      c.platterMargin = effectivePlatterMargin(c);
      c.jigSize = computeJigSize(c);
      await nextTick();
    } finally {
      restoringParameters = false;
    }
  }

  /** 把某个口径的几何写入 config(尺寸 / 板框 / 焊盘 + 钢网尺寸联动) */
  function applyVariant(mode: PanelMode, boardIndex = config.value.panelBoardIndex, force = false) {
    const cached = gerberVariants.value;
    if (!cached) return;
    const c = config.value;
    const selection = resolvePanelSelection(cached, mode, boardIndex);
    const v = selection.variant;

    // Clicking the active board must preserve its edited dimensions, decisions
    // and history. A new import always reapplies even if it reuses this geometry.
    if (!force && c.panelMode === selection.mode && c.panelBoardIndex === selection.index
      && c.pcbOutlinePoints === v.outlinePoints && c.pcbOutlineHoles === v.outlineHoles) return;

    // Relief coordinates belong to one board and must never leak to a different
    // import, panel scope or selected child board. Mode switches keep this plan.
    if (force || c.pcbOutlinePoints !== v.outlinePoints || c.pcbOutlineHoles !== v.outlineHoles
      || c.panelMode !== selection.mode || c.panelBoardIndex !== selection.index) {
      resetComponentRelief();
      invalidateStencilSizeReview(true);
    }
    if (force || c.pcbOutlinePoints !== v.outlinePoints || c.pcbOutlineHoles !== v.outlineHoles
      || c.panelMode !== selection.mode || c.panelBoardIndex !== selection.index) resetStencilPlacement();

    c.pcbSizeX = Math.round(v.width * 100) / 100;
    c.pcbSizeY = Math.round(v.height * 100) / 100;
    c.pcbOutlinePoints = v.outlinePoints;
    c.pcbOutlineHoles = v.outlineHoles;
    // 板框与焊盘必须来自同一次导入；没有锡膏层时清除上一块板的数据。
    c.stencilPadsTop = cached.hasPads ? v.topPads ?? [] : [];
    c.stencilPadsBottom = cached.hasPads ? v.bottomPads ?? [] : [];
    c.jigPrintSide = preferredJigSide(!!c.stencilPadsTop.length, !!c.stencilPadsBottom.length);

    // 钢网尺寸:口径切换会改变板子长宽,逐轴只放大不缩小
    //   下界 = ceil((板边+20)/10)*10(与 watch 同式)
    //   唇宽同步回到上限的 60%(板子尺寸变了,旧唇宽不再对应同一台阶)
    if (c.stencilSizeX < Math.ceil((c.pcbSizeX + 20) / 10) * 10) {
      c.stencilSizeX = Math.ceil((c.pcbSizeX + 20) / 10) * 10;
    }
    if (c.stencilSizeY < Math.ceil((c.pcbSizeY + 20) / 10) * 10) {
      c.stencilSizeY = Math.ceil((c.pcbSizeY + 20) / 10) * 10;
    }
    c.stencilLip = Math.round(0.6 * stencilLipMax(c) * 10) / 10;
    // 平片同样给板子留出余量;之后由用户自行设置,不再联动
    c.flatSheetSizeX = Math.max(c.flatSheetSizeX, Math.ceil((c.pcbSizeX + 20) / 10) * 10);
    c.flatSheetSizeY = Math.max(c.flatSheetSizeY, Math.ceil((c.pcbSizeY + 20) / 10) * 10);

    // A completed import or scope switch must settle its own dimensions even
    // while an in-flight history replay pauses the regular linkage watchers.
    c.platterMargin = effectivePlatterMargin(c);
    c.jigSize = computeJigSize(c);

    c.panelMode = selection.mode;
    c.panelBoardIndex = selection.index;
  }

  /** 导入 Gerber:写入两套口径并按 mode 应用(hasPads = 是否带锡膏层结果) */
  function applyGerberImport(payload: GerberImportPayload & { mode: PanelMode }) {
    invalidateStencilSizeReview();
    invalidateOutlineReview();
    historyEpoch.value++;
    gerberVariants.value = {
      panel: payload.variants.panel,
      single: payload.variants.single,
      boards: payload.variants.boards,
      hasPads: payload.hasPads,
    };
    const c = config.value;
    c.gerberFilename = payload.filename;
    gerberSourceFilename.value = payload.sourceFilename ?? null;
    gerberFileDetails.value = payload.details ?? null;
    gerberOutlineSource.value = payload.outlineSource ?? 'gerber';
    gerberOutlineFallbackReason.value = payload.outlineFallbackReason ?? null;
    c.panelAvailable = payload.isPanel;
    c.panelGrid = payload.panelGrid ?? null;
    applyVariant(payload.mode, payload.boardIndex ?? null, true);
  }

  /** 切换拼版口径(设置面板 / 导入弹窗共用) */
  function setPanelMode(mode: PanelMode) {
    if (!config.value.panelAvailable) return;
    applyVariant(mode);
  }

  /** 选择混合拼版中的具体子板。 */
  function setPanelBoard(index: number) {
    if (!Number.isInteger(index) || !config.value.panelAvailable || !gerberVariants.value) return;
    applyVariant("board", Math.max(0, Math.min(index, panelBoards.value.length - 1)));
  }

  function changePadOverrides(side: PadSide, indices: readonly number[], value?: ApertureOverride) {
    const pads = side === 'top' ? config.value.stencilPadsTop : config.value.stencilPadsBottom;
    const variants = gerberVariants.value;
    const active = variants ? resolvePanelSelection(variants, config.value.panelMode, config.value.panelBoardIndex).variant : null;
    setPadOverrides(pads, indices, value, side, variants, active);
  }

  function changePadScales(side: PadSide, edits: ReadonlyArray<readonly [number, number | undefined]>) {
    const pads = side === 'top' ? config.value.stencilPadsTop : config.value.stencilPadsBottom;
    const variants = gerberVariants.value;
    const active = variants ? resolvePanelSelection(variants, config.value.panelMode, config.value.panelBoardIndex).variant : null;
    if (edits.length) setPadScales(pads, edits, side, variants, active);
  }

  function setApertureScales(side: PadSide, indices: readonly number[], value?: number) {
    history.breakGroup();
    changePadScales(side, indices.map(index => [index, value] as const));
  }

  function setApertureOverride(side: PadSide, index: number, value?: ApertureOverride) {
    setApertureOverrides(side, [index], value);
  }

  function setApertureOverrides(side: PadSide, indices: readonly number[], value?: ApertureOverride) {
    history.breakGroup();
    changePadOverrides(side, indices, value);
  }

  function resetApertureOverrides(side: PadSide) {
    history.breakGroup();
    const pads = side === 'top' ? config.value.stencilPadsTop : config.value.stencilPadsBottom;
    changePadOverrides(side, pads.flatMap((pad, index) => pad.apertureOverride ? [index] : []));
  }

  /** 丢弃拼版状态:替换 / 清除导入后不再持有该文件的两种口径 */
  function clearPanelScope() {
    historyEpoch.value++;
    gerberVariants.value = null;
    gerberSourceFilename.value = null;
    gerberFileDetails.value = null;
    gerberOutlineSource.value = null;
    gerberOutlineFallbackReason.value = null;
    invalidateOutlineReview();
    config.value.panelAvailable = false;
    config.value.panelGrid = null;
    config.value.panelMode = "panel";
    config.value.panelBoardIndex = null;
    resetComponentRelief();
    resetStencilPlacement();
  }

  function resetComponentRelief() {
    config.value.componentReliefEnabled = false;
    config.value.jigPrintSide = 'top';
    config.value.jigTrayMode = 'single';
    config.value.jigFixtures = null;
    config.value.jigReversibleSettings = null;
    config.value.componentReliefRegions = emptyReliefPlans();
  }

  function resetStencilPlacement() {
    retainedPlacementStates.clear();
    stencilPlacementDrafts.value = emptyPlacementPlans();
    const c = config.value;
    c.stencilPlacements = emptyPlacementPlans();
    c.stencilSharedSheet = false;
    c.stencilPlacementEnabled = false;
    stencilPlacementSourceRevision.value++;
  }

  function setSharedStencilSheet(enabled: boolean, samePhotoPlacements?: StencilPlacementPlans) {
    const c = config.value;
    const arrangementChanged = enabled !== c.stencilSharedSheet;
    if (!arrangementChanged && (!enabled || c.stencilPlacementEnabled)) return;
    history.breakGroup();
    if (!arrangementChanged) {
      if (enabled) c.stencilPlacementEnabled = true;
      return;
    }
    const wasSeparate = isSeparateJig(c);
    if (enabled && wasSeparate && c.jigFixtures) {
      const side = c.jigPrintSide;
      c.jigFixtures = { ...c.jigFixtures, [side]: pickJigFixture(c) };
      for (const face of STENCIL_SIDES) {
        if (face === side) continue;
        const s = c.jigFixtures[face];
        retainPlacementState(placementContextKey([s.stencilSizeX, s.stencilSizeY, false, face]), {
          confirmed: { ...emptyPlacementPlans(), [face]: c.stencilPlacements[face] }, drafts: emptyPlacementPlans(),
        });
      }
    }
    if (!enabled && c.jigTrayMode === 'separate' && c.jigFixtures) {
      const outgoing = placementContextKey(placementContext());
      retainPlacementState(outgoing, { confirmed: copyPoses(c.stencilPlacements), drafts: copyPoses(stencilPlacementDrafts.value) });
      switchingFixture = true;
      try {
        c.stencilSharedSheet = false;
        showFixture(c.jigFixtures[c.jigPrintSide]);
        const restored = emptyPlacementPlans();
        for (const face of STENCIL_SIDES) {
          const s = c.jigFixtures[face];
          const key = placementContextKey([s.stencilSizeX, s.stencilSizeY, false, face]);
          restored[face] = (key && retainedPlacementStates.get(key)?.confirmed[face]) || null;
          if (key) retainedPlacementStates.delete(key);
        }
        c.stencilPlacements = restored;
        stencilPlacementDrafts.value = emptyPlacementPlans();
      } finally { switchingFixture = false; }
      return;
    }
    const photo = wasSeparate ? undefined : samePhotoPlacements;
    c.stencilSharedSheet = enabled;
    if (enabled) c.stencilPlacementEnabled = true;
    if (!enabled || !photo || !hasPoses(photo)) return;

    // The context watcher has restored any separately confirmed shared layout.
    // Keep a complete one. Without a complete same-photo result, never combine
    // a new face with an older confirmed face from another setup.
    const restored = c.stencilPlacements;
    if (restored.top && restored.bottom) return;
    if (hasPoses(restored) && !(photo.top && photo.bottom)) return;

    c.stencilPlacements = copyPoses(photo);
    const drafts = { ...stencilPlacementDrafts.value };
    for (const side of STENCIL_SIDES) if (c.stencilPlacements[side]) drafts[side] = null;
    stencilPlacementDrafts.value = drafts;
  }

  function setStencilPlacementDraft(side: JigPrintSide, draft: BoardPlacement | null) {
    if (draft !== null && !isValidPlacement(draft)) return;
    // Reselecting an angle or returning to the confirmed numbers has nothing
    // to review and should leave the existing preview available.
    const next = sameStencilPlacement(draft, config.value.stencilPlacements[side]) ? null : draft;
    const drafts = stencilPlacementDrafts.value;
    if (!sameStencilPlacement(next, drafts[side])) stencilPlacementDrafts.value = { ...drafts, [side]: next ? { ...next } : null };
  }

  /** Replace both sides' positions at once (a photo yields both), as one undo step. */
  function setStencilPlacements(plans: StencilPlacementPlans, enable = true) {
    history.breakGroup();
    const current = config.value.stencilPlacements;
    const keep = (side: JigPrintSide) => !isValidPlacement(plans[side]) ? null
      : plans[side] === current[side] ? current[side] : { ...plans[side] };
    const next = { top: keep('top'), bottom: keep('bottom') };
    stencilPlacementDrafts.value = {
      top: next.top === current.top ? stencilPlacementDrafts.value.top : null,
      bottom: next.bottom === current.bottom ? stencilPlacementDrafts.value.bottom : null,
    };
    config.value.stencilPlacements = next;
    if (enable) config.value.stencilPlacementEnabled = true;
  }

  function setStencilPlacement(side: JigPrintSide, placement: BoardPlacement | null) {
    if (placement !== null && !isValidPlacement(placement)) return;
    const c = config.value;
    stencilPlacementDrafts.value = { ...stencilPlacementDrafts.value, [side]: null };
    c.stencilPlacements = { ...c.stencilPlacements, [side]: placement ? { ...placement } : null };
  }

  function setComponentReliefRegions(regions: ComponentReliefRegion[]) {
    const c = config.value;
    c.componentReliefRegions = { ...c.componentReliefRegions, [c.jigPrintSide]: regions };
  }

  function materializeActiveReliefDepths() {
    const c = config.value;
    const fixed = materializeReliefDepths(c.componentReliefRegions, c.componentReliefDepth);
    c.componentReliefRegions = isSeparateJig(c)
      ? { ...c.componentReliefRegions, [c.jigPrintSide]: fixed[c.jigPrintSide] } : fixed;
  }

  function setComponentReliefDefaultDepth(depth: number | undefined) {
    if (depth === undefined || !Number.isFinite(depth) || depth < 0.5 || depth > 20 || depth === config.value.componentReliefDepth) return;
    const c = config.value;
    materializeActiveReliefDepths();
    c.componentReliefDepth = depth;
  }

  function setJigPrinting(side: JigPrintSide, trayMode = config.value.jigTrayMode) {
    const c = config.value;
    if (side === c.jigPrintSide && trayMode === c.jigTrayMode) return;
    const wasSeparate = isSeparateJig(c);
    const next = { ...c, jigTrayMode: trayMode };
    const willSeparate = isSeparateJig(next);
    const wasReversible = isReversibleJig(c);
    const willReversible = isReversibleJig(next);
    const switchingReversible = wasReversible !== willReversible;
    const outgoingSide = c.jigPrintSide;
    const outgoing = pickJigFixture(c);
    const previousPoses = c.stencilPlacements;
    const previousFixtures = c.jigFixtures;
    history.breakGroup();
    switchingFixture = true;
    try {
      if (wasSeparate && c.jigFixtures) c.jigFixtures = { ...c.jigFixtures, [outgoingSide]: outgoing };
      if (wasSeparate && !willSeparate && c.jigFixtures) {
        for (const face of STENCIL_SIDES) {
          const settings = c.jigFixtures[face];
          retainPlacementState(placementContextKey([settings.stencilSizeX, settings.stencilSizeY, false, face]), {
            confirmed: { ...emptyPlacementPlans(), [face]: previousPoses[face] },
            drafts: emptyPlacementPlans(),
          });
        }
      } else if (switchingReversible) {
        retainPlacementState(placementContextKey(placementContext()), {
          confirmed: copyPoses(previousPoses), drafts: copyPoses(stencilPlacementDrafts.value),
        });
      }
      if (wasReversible && !willReversible) c.jigReversibleSettings = outgoing;

      if (willSeparate && !c.jigFixtures) c.jigFixtures = { top: outgoing, bottom: outgoing };
      c.jigPrintSide = side;
      c.jigTrayMode = trayMode;
      if (wasSeparate && !willSeparate && side !== outgoingSide && c.jigFixtures) {
        showFixture(c.jigFixtures[side]);
      }

      if (willSeparate && c.jigFixtures) {
        showFixture(c.jigFixtures[side]);
        if (!wasSeparate) {
          const poses = emptyPlacementPlans();
          for (const face of STENCIL_SIDES) {
            const settings = c.jigFixtures[face];
            const key = placementContextKey([settings.stencilSizeX, settings.stencilSizeY, false, face]);
            const retained = takePlacementState(key);
            const sameSize = settings.stencilSizeX === outgoing.stencilSizeX && settings.stencilSizeY === outgoing.stencilSizeY;
            poses[face] = retained?.confirmed[face] ?? (sameSize && !previousFixtures ? previousPoses[face] : null);
          }
          c.stencilPlacements = poses;
          stencilPlacementDrafts.value = emptyPlacementPlans();
        }
      } else if (switchingReversible || wasSeparate) {
        const remembered = willReversible ? c.jigReversibleSettings : null;
        if (remembered) showFixture(remembered);
        const retained = switchingReversible ? takePlacementState(placementContextKey(placementContext())) : undefined;
        const poses = emptyPlacementPlans();
        if (!remembered && !retained) {
          for (const face of STENCIL_SIDES) {
            const settings = wasSeparate ? c.jigFixtures?.[face] ?? outgoing : outgoing;
            if (settings.stencilSizeX === c.stencilSizeX && settings.stencilSizeY === c.stencilSizeY) poses[face] = previousPoses[face];
          }
        }
        c.stencilPlacements = retained?.confirmed ?? poses;
        stencilPlacementDrafts.value = retained?.drafts ?? emptyPlacementPlans();
      }
      if (wasSeparate !== willSeparate || switchingReversible) invalidateStencilSizeReview(true);
    } finally { switchingFixture = false; }
  }

  function setMode(mode: AppMode) {
    config.value.appMode = mode;
  }

  /** 套用结构预设:一键写入螺丝/结构高度类参数。
   *  派生值(孔径/螺母尺寸由 screwSpec watch、platterHeight 由 baseHeight watch、
   *  jigSize 由尺寸 watch)自动联动,无需手动重算。 */
  function applyPreset(id: string) {
    const preset = STRUCTURE_PRESETS.find((p) => p.id === id);
    if (!preset) return;
    history.breakGroup();
    const c = config.value;
    c.screwSpec = preset.apply.screwSpec;
    c.screwSpacing = preset.apply.screwSpacing;
    c.baseHeight = preset.apply.baseHeight;
    c.topCoverHeight = preset.apply.topCoverHeight;
    c.insertHeight = preset.apply.insertHeight;
    c.useHexNut = preset.apply.useHexNut;
  }

  /** 重置高级参数为默认值;基础区(PCB 尺寸/厚度/钢网/缺口位置/
   *  Gerber 轮廓)保留 —— 重置按钮在高级区内,只管高级参数。
   *  注意必须 Object.assign 原地改:整体替换 config.value 会触发
   *  pcbSizeX/Y 联动 watcher(数组引用变化被误判为值变化),
   *  把用户手填的钢网尺寸覆盖成自动推荐值 */
  function reset() {
    history.breakGroup();
    // A manufacturing-default reset must not discard board-specific editing.
    // Resolve legacy depths before changing the default used for new regions.
    setComponentReliefDefaultDepth(DEFAULT.componentReliefDepth);
    Object.assign(config.value, {
      screwSpacing: DEFAULT.screwSpacing,
      screwSpec: DEFAULT.screwSpec,
      baseHeight: DEFAULT.baseHeight,
      topCoverHeight: DEFAULT.topCoverHeight,
      pcbPocketClearance: DEFAULT.pcbPocketClearance,
      windowGap: DEFAULT.windowGap,
      postClearance: DEFAULT.postClearance,
      insertHeight: DEFAULT.insertHeight,
      platterMargin: DEFAULT.platterMargin,
      platterCornerRadius: DEFAULT.platterCornerRadius,
      ejectSlotWidth: DEFAULT.ejectSlotWidth,
      ejectHoleDiameter: DEFAULT.ejectHoleDiameter,
      cornerScrewD: DEFAULT.cornerScrewD,
      periScrewD: DEFAULT.periScrewD,
      outerCornerRadius: DEFAULT.outerCornerRadius,
      useHexNut: DEFAULT.useHexNut,
      nutAcrossFlats: DEFAULT.nutAcrossFlats,
      nutHeight: DEFAULT.nutHeight,
      nutPocketClearance: DEFAULT.nutPocketClearance,
    });
    // 派生参数重算(margin 影响窗口→jig 尺寸;platterHeight 随 baseHeight)
    config.value.platterMargin = effectivePlatterMargin(config.value);
    config.value.jigSize = computeJigSize(config.value);
  }

  // Python 引擎状态(python + CAD 依赖)
  const pythonPath = ref<string | null>(null);
  const pythonDetected = ref(false); // = 找到 python 且依赖齐全
  const depsMissing = ref<string[]>([]);
  const pythonError = ref<string | null>(null);
  const engineLoading = ref(false);
  const bundledEngine = ref(false); // 使用随应用打包的内置引擎

  let engineProbe: Promise<void> | null = null;
  let probeRevision = 0;
  function detectPython(force = false) {
    if (engineProbe && !force) return engineProbe;
    if (force) pythonDetected.value = false;
    const revision = ++probeRevision;
    engineProbe = readEngineStatus(revision);
    return engineProbe;
  }

  async function readEngineStatus(revision: number) {
    pythonError.value = null;
    engineLoading.value = true;
    try {
      const st = await invoke<{
        python_path: string | null;
        deps_ok: boolean;
        missing: string[];
        bundled: boolean;
        probe_error?: string | null;
      }>("get_engine_status");
      if (revision !== probeRevision) return;
      pythonPath.value = st.python_path;
      pythonError.value = st.probe_error ?? null;
      depsMissing.value = st.missing ?? [];
      bundledEngine.value = !!st.bundled;
      // 只有 python + 依赖全齐才算就绪(否则常驻 server 起不来)
      pythonDetected.value = !!st.python_path && st.deps_ok;
    } catch (e) {
      if (revision !== probeRevision) return;
      pythonPath.value = null;
      pythonDetected.value = false;
      depsMissing.value = [];
      bundledEngine.value = false;
      pythonError.value = e instanceof Error ? e.message : String(e);
    } finally {
      if (revision === probeRevision) { engineLoading.value = false; engineProbe = null; }
    }
  }

  const history = useParameterHistory({
    config: () => canonicalJigJob(config.value),
    context: () => {
      const c = config.value;
      return [historyEpoch.value, c.appMode, c.panelMode, c.panelBoardIndex, c.gerberFilename, c.pcbOutlinePoints,
        c.pcbOutlineHoles, c.stencilPadsTop, c.stencilPadsBottom, c.panelAvailable];
    },
    restore: async (snapshot) => {
      // Replay all linked values together; screwSpec must not overwrite custom
      // hole/nut sizes, and size watchers must not shrink a manually sized jig.
      restoringParameters = true;
      try {
        const { apertures, ...parameters } = snapshot;
        const outgoing = placementContextKey(placementContext());
        const confirmed = copyPoses(config.value.stencilPlacements);
        const previous = config.value;
        const before = STENCIL_SIDES.map(side => pickJigFixture(configForJigSide(side)));
        const viewed = previous.jigPrintSide;
        const wasSeparate = isSeparateJig(previous);
        const restoresSeparate = isSeparateJig({ ...previous, ...parameters });
        const projection = restoresSeparate && parameters.jigFixtures ? parameters.jigFixtures[viewed] : undefined;
        stencilPlacementDrafts.value = emptyPlacementPlans();
        switchingFixture = !!projection;
        try {
          Object.assign(config.value, parameters, projection ? { ...projection, jigPrintSide: viewed } : {});
        } finally { switchingFixture = false; }
        if (restoresSeparate !== wasSeparate) invalidateStencilSizeReview(true);
        else if (restoresSeparate) for (const [index, side] of STENCIL_SIDES.entries()) {
          const next = configForJigSide(side), old = before[index];
          if (old.stencilSizeX !== next.stencilSizeX || old.stencilSizeY !== next.stencilSizeY) {
            fixtureSizeReviews.value[side] = false;
            stencilSizeReviewRevision.value++;
          }
        }
        const incoming = placementContextKey(placementContext());
        if (incoming !== outgoing) retainPlacementState(outgoing, { confirmed, drafts: emptyPlacementPlans() });
        // Undo's snapshot is authoritative for the context it restored.
        if (incoming) retainedPlacementStates.delete(incoming);
        for (const side of ['top', 'bottom'] as const) {
          const overrides = new Map(apertures[side]);
          const pads = side === 'top' ? config.value.stencilPadsTop : config.value.stencilPadsBottom;
          for (const value of [undefined, 'open', 'closed'] as const) {
            const indices = pads.flatMap((pad, index) => pad.apertureOverride !== overrides.get(index) && overrides.get(index) === value ? [index] : []);
            changePadOverrides(side, indices, value);
          }
          const scales = new Map(side === 'top' ? apertures.topScales : apertures.bottomScales);
          const scaleEdits = pads.flatMap((pad, index) => {
            const scale = scales.get(index);
            return pad.apertureScale !== scale ? [[index, scale] as const] : [];
          });
          changePadScales(side, scaleEdits);
        }
        await nextTick();
      } finally { restoringParameters = false; }
    },
  });

  return {
    config,
    gerberSourceFilename,
    gerberFileDetails,
    gerberOutlineSource,
    gerberImporting,
    gerberOutlineFallbackReason,
    outlineEstimateReviewed,
    outlineReviewRevision,
    confirmOutlineEstimateReview,
    stencilSizeReviewed,
    allJigStencilSizesReviewed,
    isStencilSizeReviewedFor,
    configForJigSide,
    stencilSizeReviewRevision,
    confirmStencilSizeReview,
    screwPositions,
    warnings,
    pythonPath,
    pythonDetected,
    depsMissing,
    pythonError,
    engineLoading,
    bundledEngine,
    applyGerberImport,
    setPanelMode,
    setPanelBoard,
    setApertureOverride,
    setApertureOverrides,
    setApertureScales,
    resetApertureOverrides,
    setComponentReliefRegions,
    setComponentReliefDefaultDepth,
    stencilPlacementHasDrafts,
    stencilPlacementDrafts,
    stencilPlacementSourceRevision: computed(() => stencilPlacementSourceRevision.value),
    setSharedStencilSheet,
    setJigPrinting,
    setStencilPlacementDraft,
    setStencilPlacements,
    setStencilPlacement,
    panelBoards,
    panelOverview,
    selectedPanelBoard,
    clearPanelScope,
    applyUserSettings,
    setMode,
    applyPreset,
    reset,
    detectPython,
    canUndo: history.canUndo,
    canRedo: history.canRedo,
    historyBusy: history.busy,
    undo: history.undo,
    redo: history.redo,
    clearParameterHistory: history.clear,
    beginParameterInteraction: history.beginInteraction,
    endParameterInteraction: history.endInteraction,
  };
});
