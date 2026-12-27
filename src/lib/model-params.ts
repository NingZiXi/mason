import type { AppConfig } from "../stores/config";
import { isReversibleJig } from './jig-printing';
import type { PadPolygon } from "./gerber/pads";
import { activeReliefRegions, effectiveInsertHeight, effectiveJigPrintSide, reliefRegionDepth, type ComponentReliefRegion } from './component-relief';
import { activeBoardPlacement, enginePlacement, peerBoardPlacement, placementGeometryKey, sharedStencilTrayPlacements } from './stencil-placement';

// Image polarity applies to the whole pad; part polarity and holes apply inside it.
export const enginePads = (pads: PadPolygon[]) => pads.map(({ type, polarity, parts, padRole, padRoleSource, apertureOverride, apertureScale }) => ({
  type, polarity, parts, ...(padRole ? { padRole } : {}), ...(padRoleSource ? { padRoleSource } : {}),
  ...(apertureOverride ? { apertureOverride } : {}),
  ...(polarity === 'D' && apertureScale !== undefined ? { apertureScale } : {}),
}));

// A through cut ignores its remembered blind-pocket depth. Normalize missing
// and explicit false flags so equivalent saved plans share the same mesh.
const reliefGeometry = (region: ComponentReliefRegion, defaultDepth: number) => ({
  id: region.id, shape: region.shape, x: region.x, y: region.y, width: region.width, height: region.height,
  points: region.points, through: region.through === true, overhang: region.overhang === true ? true : undefined,
  depth: region.through ? undefined : reliefRegionDepth(region, defaultDepth),
});

/** Both sides cut the same tray, so either relief plan can invalidate its mesh. */
export function modelReliefGeometry(c: AppConfig) {
  if (c.appMode !== 'jig' || !c.componentReliefEnabled) return null;
  const normalize = (regions: AppConfig['componentReliefRegions']['top']) =>
    regions.map(region => reliefGeometry(region, c.componentReliefDepth));
  return sharedStencilTrayPlacements(c) || isReversibleJig(c)
    ? ['shared-tray', normalize(c.componentReliefRegions.top), normalize(c.componentReliefRegions.bottom)]
    : [c.jigPrintSide, normalize(activeReliefRegions(c))];
}

/** Length and width of a frameless stencil; null while a framed one is made. */
export const flatSheetSize = (c: AppConfig): [number, number] | null =>
  c.appMode === 'stencil' && c.stencilFlatSheet ? [c.flatSheetSizeX, c.flatSheetSizeY] : null;

// Keep the exact serialized geometry: keys must also match deep-copied export
// snapshots. JSON never contains an unescaped newline, so fields stay distinct.
export interface ImportedGeometryKeys { outline: string; holes: string; top: string; bottom: string }
function withGeometry(scalars: object, outline: string, holes: string, top: string, bottom: string) {
  return JSON.stringify(scalars) + '\n' + outline + '\n' + holes + '\n' + top + '\n' + bottom;
}

// 计算当前参数的 hash(用于判断是否需要重新生成)
export function modelParamsHash(c: AppConfig, keys?: ImportedGeometryKeys) {
  // 只 hash 跟几何相关的参数(避免无关改动触发重渲染)
  // pcbOutlinePoints 用完整点列表:同点数的异形板框也要正确失效
  // mode 必须入 hash:钢网/治具模式下同一钢网尺寸生成不同外框
  return withGeometry({
    mode: c.appMode,
    pcb: [c.pcbSizeX, c.pcbSizeY, c.pcbThickness, c.pcbPocketClearance, c.stencilSizeX, c.stencilSizeY],
    screw: [c.screwSpacing, c.screwSpec, c.useHexNut, c.nutAcrossFlats, c.nutHeight, c.nutPocketClearance],
    dims: [c.baseHeight, c.topCoverHeight, c.jigSize, c.insertHeight, c.platterHeight, c.platterCornerRadius, c.ejectSlotWidth,
      c.appMode === 'jig' && c.ejectSlotWidth > 0 ? c.ejectHoleDiameter : 0,
      c.cornerScrewD, c.postClearance, c.periScrewD, c.outerCornerRadius, c.stencilLip, c.windowGap],
    notch: [c.pryNotchSides, c.pryNotchScale],
    placement: [placementGeometryKey(c), c.appMode === 'jig' && !sharedStencilTrayPlacements(c) ? c.jigPrintSide : null, isReversibleJig(c)],
    relief: modelReliefGeometry(c),
    stencil: [c.stencilThickness, c.padShrink, c.stencilFrameWidth, c.stencilCornerRadius, c.stencilFrameShape, c.pocketClearance,
      c.stencilTaper, c.stencilStagger, c.stencilStaggerGap, c.stencilStaggerOffset,
      c.stencilFilterTestPoints, c.stencilTestPointMaxDia, c.stencilTestPointIsolation,
      c.stencilGrid, c.stencilGridSize, c.stencilGridBar],
    sheet: flatSheetSize(c),
  }, keys?.outline ?? JSON.stringify(c.pcbOutlinePoints), keys?.holes ?? JSON.stringify(c.pcbOutlineHoles),
  keys?.top ?? JSON.stringify(enginePads(c.stencilPadsTop)), keys?.bottom ?? JSON.stringify(enginePads(c.stencilPadsBottom)));
}
export function buildScadParams(c: AppConfig, top = enginePads(c.stencilPadsTop), bottom = enginePads(c.stencilPadsBottom)) {
  const pair = sharedStencilTrayPlacements(c);
  const sheet = flatSheetSize(c);
  const reversible = isReversibleJig(c);
  const reversiblePlacement = (side: 'top' | 'bottom') => activeBoardPlacement({ ...c, jigPrintSide: side });
  const placement = reversible ? reversiblePlacement('top') : pair?.top ?? (c.appMode === 'jig' ? activeBoardPlacement(c) : null);
  const peer = reversible ? reversiblePlacement('bottom') : pair?.bottom ?? (placement ? peerBoardPlacement(c) : null);
  return {
    pcb_size_x: c.pcbSizeX,
    pcb_size_y: c.pcbSizeY,
    pcb_thickness: c.pcbThickness,
    pcb_pocket_clearance: c.pcbPocketClearance,
    pcb_outline_points: c.pcbOutlinePoints,
    pcb_outline_holes: c.pcbOutlineHoles,
    // 治具模式:钢网外缘由 X/Y 两轴给定(可为矩形),凸台/窗口逐轴推导;
    // 钢网模式:独立钢网外框由 板框+边框宽/外框形状 推导,两轴置 0
    // (compute_frame_poly 里 stencil_size_x/y > 0 会短路,忽略 frame_shape/frame_width)
    stencil_size_x: c.appMode === "stencil" ? 0 : c.stencilSizeX,
    stencil_size_y: c.appMode === "stencil" ? 0 : c.stencilSizeY,
    screw_spacing: c.screwSpacing,
    screw_spec: c.screwSpec,
    base_height: c.baseHeight,
    top_cover_height: c.topCoverHeight,
    jig_size: c.jigSize,
    insert_height: effectiveInsertHeight(c),
    component_relief_enabled: c.appMode === 'jig' && c.componentReliefEnabled,
    component_relief_depth: c.componentReliefDepth,
    component_relief_regions: (pair || reversible) && c.componentReliefEnabled ? c.componentReliefRegions.top : activeReliefRegions(c),
    component_relief_regions_peer: (pair || reversible) && c.componentReliefEnabled ? c.componentReliefRegions.bottom : [],
    jig_print_side: pair || reversible ? 'top' as const : effectiveJigPrintSide(c),
    reversible_jig_tray: reversible,
    shared_stencil_tray: !!pair,
    pcb_placement: enginePlacement(placement, !!pair),
    pcb_placement_peer: enginePlacement(peer, !!pair),
    platter_height: c.platterHeight,
    stencil_lip: c.stencilLip,
    window_gap: c.windowGap,
    platter_corner_radius: c.platterCornerRadius,
    eject_slot_width: c.ejectSlotWidth,
    eject_hole_diameter: c.ejectHoleDiameter,
    pry_notch_sides: c.pryNotchSides,
    pry_notch_scale: c.pryNotchScale,
    corner_screw_d: c.cornerScrewD,
    post_clearance: c.postClearance,
    peri_screw_d: c.periScrewD,
    outer_corner_radius: c.outerCornerRadius,
    use_hex_nut: c.useHexNut,
    nut_across_flats: c.nutAcrossFlats,
    nut_height: c.nutHeight,
    nut_pocket_clearance: c.nutPocketClearance,
    // PCB 钢网(一体式)参数
    stencil_thickness: c.stencilThickness,
    pad_shrink: c.padShrink,
    stencil_frame_width: c.stencilFrameWidth,
    stencil_corner_radius: c.stencilCornerRadius,
    stencil_frame_shape: c.stencilFrameShape,
    ...(sheet ? { stencil_flat_sheet: true, stencil_sheet_x: sheet[0], stencil_sheet_y: sheet[1] } : {}),
    pocket_clearance: c.pocketClearance,
    stencil_taper: c.stencilTaper,
    stencil_stagger: c.stencilStagger,
    stencil_stagger_gap: c.stencilStaggerGap,
    stencil_stagger_offset: c.stencilStaggerOffset,
    stencil_filter_test_points: c.stencilFilterTestPoints,
    stencil_test_point_max_dia: c.stencilTestPointMaxDia,
    stencil_test_point_isolation: c.stencilTestPointIsolation,
    stencil_grid: c.stencilGrid,
    stencil_grid_size: c.stencilGridSize,
    stencil_grid_bar: c.stencilGridBar,
    stencil_pads_top: top,
    stencil_pads_bottom: bottom,
  };
}

/** Jig meshes use the PCB outline and relief regions, never its paste pads.
 * A stencil only needs its own face. Keep unused vertices out of desktop IPC. */
export function previewPartParams(params: ReturnType<typeof buildScadParams>, part: string) {
  return { ...params, stencil_pads_top: part === 'stencil_top' ? params.stencil_pads_top : [],
    stencil_pads_bottom: part === 'stencil_bottom' ? params.stencil_pads_bottom : [] };
}

/** Conservative part keys: changes in the other manufacturing mode/PCB side
 * cannot invalidate this mesh. Keep shared outline and notch inputs. */
export function scadPartHash(params: ReturnType<typeof buildScadParams>, part: string, keys?: ImportedGeometryKeys) {
  const stencil = part.startsWith("stencil_");
  const stencilShared = new Set(["pcb_size_x", "pcb_size_y", "pcb_thickness",
    "outer_corner_radius", "pry_notch_sides", "pry_notch_scale", "pocket_clearance", "pad_shrink"]);
  const unusedJigInputs = new Set(part === "insert"
    ? ["screw_spacing", "screw_spec", "peri_screw_d", "use_hex_nut", "nut_across_flats", "nut_height", "nut_pocket_clearance", "platter_height"]
    : ["insert_height", "platter_height", "pcb_thickness", "eject_slot_width", "eject_hole_diameter", "pry_notch_sides", "pry_notch_scale",
      ...(part === "cover" ? ["base_height", "use_hex_nut", "nut_across_flats", "nut_height", "nut_pocket_clearance"] : ["top_cover_height"])]);
  if (params.pcb_placement && !stencil && part !== 'insert') {
    // Both heights determine whether the window needs a different contact profile.
    unusedJigInputs.delete('base_height');
    unusedJigInputs.delete('top_cover_height');
  }
  const { pcb_outline_points, pcb_outline_holes, stencil_pads_top, stencil_pads_bottom, ...scalars } = params;
  // A shared frame gets the same pair of poses when either face is selected.
  // Canonicalize by face for its cache key; tray pockets still depend on the active one.
  const sharedFrame = !stencil && part !== 'insert' && scalars.pcb_placement && scalars.pcb_placement_peer;
  const frameScalars = sharedFrame && scalars.jig_print_side === 'bottom'
    ? { ...scalars, jig_print_side: 'top', pcb_placement: scalars.pcb_placement_peer, pcb_placement_peer: scalars.pcb_placement }
    : scalars;
  const geometryParams = part === 'insert' ? { ...scalars,
    eject_hole_diameter: params.eject_slot_width > 0 ? params.eject_hole_diameter : 0,
    component_relief_regions: params.component_relief_regions.map(region => reliefGeometry(region, params.component_relief_depth)),
    component_relief_regions_peer: params.component_relief_regions_peer.map(region => reliefGeometry(region, params.component_relief_depth)),
  } : frameScalars;
  return withGeometry(Object.fromEntries(Object.entries(geometryParams).filter(([key]) => {
    // The default is not model geometry; legacy fallback is resolved above.
    if (key === 'component_relief_depth') return false;
    if (stencil) {
      return key.startsWith("stencil_") || stencilShared.has(key);
    }
    if (part !== 'insert' && ['component_relief_regions', 'component_relief_regions_peer'].includes(key)) return false;
    return (!key.startsWith("stencil_") || ["stencil_size_x", "stencil_size_y", "stencil_lip", "stencil_corner_radius", "stencil_frame_width", "stencil_frame_shape"].includes(key))
      && key !== "pad_shrink" && !unusedJigInputs.has(key);
  })), keys?.outline ?? JSON.stringify(pcb_outline_points),
  (stencil || part === 'insert' || params.reversible_jig_tray) ? keys?.holes ?? JSON.stringify(pcb_outline_holes) : '',
  part === 'stencil_top' ? keys?.top ?? JSON.stringify(stencil_pads_top) : '',
  part === 'stencil_bottom' ? keys?.bottom ?? JSON.stringify(stencil_pads_bottom) : '');
}
