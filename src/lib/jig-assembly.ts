import * as THREE from "three";
import type { PadPolygon } from "./gerber/pads";
import { createStencilTexture } from "./gerber-pad-texture";
import { buildPcbPreview, recolorPcbPreview } from "./pcb-preview";
import { getModelPalette, type ModelPalette } from "./model-palette";
import { orientBoardPads, type JigPrintSide } from './component-relief';
import { placeBoardPads, STENCIL_SIDES, type BoardPlacement, type StencilPlacementPlans } from './stencil-placement';
import { buildSharedSlotGuides, disposeSharedSlotGuides, recolorSharedSlotGuides, reflectionOnSheet, showSharedSlotSide, SLOT_GUIDES } from './jig-slot-guides';

type Ring = readonly (readonly [number, number])[];
// Visual sheet thickness only; this is not the independent printed-stencil setting.
export const ASSEMBLY_STENCIL_THICKNESS = 0.2;

export interface AssemblyOptions {
  insertHeight: number;
  baseHeight: number;
  topCoverHeight: number;
  screwSpec: string;
  useHexNut: boolean;
  nutAcrossFlats: number;
  nutHeight: number;
  screwPositions: readonly (readonly [number, number])[];
  pcbOutlinePoints?: Ring;
  pcbOutlineHoles?: readonly Ring[];
  pcbThickness?: number;
  environmentMap?: THREE.Texture | null;
  stencilSizeX?: number;
  stencilSizeY?: number;
  stencilPadsTop?: readonly PadPolygon[];
  stencilPadsBottom?: readonly PadPolygon[];
  palette?: ModelPalette;
  jigPrintSide?: JigPrintSide;
  /** Board position on the stencil; the sheet and jig stay centred. */
  placement?: BoardPlacement | null;
  /** Poses for both aperture groups on the same physical stencil. */
  sharedPositions?: StencilPlacementPlans;
}

type MaterialAppearance = Pick<THREE.Material, "opacity" | "alphaTest" | "transparent" | "depthWrite">;
type JigPartName = "insert" | "base" | "cover";
type PartAppearance = {
  object: THREE.Object3D;
  materials: Map<THREE.Material, MaterialAppearance>;
  amount: number;
  opacity: number;
  transition: { from: number; to: number; start: number; duration: number } | null;
};
type AssemblyAppearance = {
  relief: boolean;
  requestedVisibility: [boolean, boolean];
  parts: PartAppearance[];
  layers: readonly [PartAppearance | undefined, PartAppearance | undefined];
};
const appearanceStates = new WeakMap<THREE.Group, AssemblyAppearance>();

function getAppearance(group: THREE.Group) {
  const existing = appearanceStates.get(group);
  if (existing) return existing;
  const parts = group.children.filter(object => object.name !== SLOT_GUIDES).map((object): PartAppearance => {
    const materials = new Map<THREE.Material, MaterialAppearance>();
    object.traverse(child => {
      if (!(child instanceof THREE.Mesh)) return;
      const meshMaterials: THREE.Material[] = Array.isArray(child.material) ? child.material : [child.material];
      for (const material of meshMaterials) {
        const { opacity, alphaTest, transparent, depthWrite } = material;
        materials.set(material, { opacity, alphaTest, transparent, depthWrite });
      }
    });
    return { object, materials, amount: object.visible ? 1 : 0, opacity: 1, transition: null };
  });
  const pcb = parts.find(part => part.object.name === "pcb" || part.object.name === "pcb-placement");
  const stencil = parts.find(part => part.object.name === "metal-stencil");
  const state: AssemblyAppearance = {
    relief: false, parts, layers: [pcb, stencil],
    requestedVisibility: [pcb?.object.visible ?? true, stencil?.object.visible ?? true],
  };
  appearanceStates.set(group, state);
  return state;
}

function applyPartAppearance(part: PartAppearance, state: AssemblyAppearance) {
  // A hidden layer has its normal material ready for the next reveal.
  const relief = state.relief && part.object.name !== "insert";
  const opacityFactor = (relief ? 0.18 : 1) * (part.amount || 1) * part.opacity;
  const fading = opacityFactor < 1;
  // Parameter changes briefly dim solids. Keep their depth while they remain
  // mostly opaque; true layer fades and relief inspection must reveal behind them.
  const solidKeepsOcclusion = part.opacity < 1 && opacityFactor >= 0.8;
  for (const [material, original] of part.materials) {
    const transparent = original.transparent || relief || fading;
    if (material.transparent !== transparent) {
      material.transparent = transparent;
      material.needsUpdate = true;
    }
    material.opacity = original.opacity * opacityFactor;
    material.depthWrite = original.depthWrite && !relief && (!fading || solidKeepsOcclusion);
    // Three applies alpha testing after opacity and the map are multiplied.
    // Scale both terms so PCB pads and stencil apertures keep the same cutout.
    material.alphaTest = original.alphaTest * (opacityFactor || 1);
  }
}

function applyLayerAmount(layer: PartAppearance, amount: number, state: AssemblyAppearance) {
  layer.amount = amount;
  layer.object.visible = amount > 0;
  applyPartAppearance(layer, state);
}

/** Reveal the tray without discarding layer visibility, fades, or the explosion pose. */
export function setJigReliefInspection(group: THREE.Group, enabled: boolean) {
  const state = getAppearance(group);
  if (state.relief === enabled) return;
  state.relief = enabled;
  for (const part of state.parts) {
    if (part.object.name !== "insert") applyPartAppearance(part, state);
  }
}

/** Retint the existing assembly without invalidating its geometry or pose. */
export function recolorJigAssembly(group: THREE.Group, palette: ModelPalette) {
  const pcb = group.getObjectByName("pcb");
  if (pcb instanceof THREE.Mesh) recolorPcbPreview(pcb, palette);
  recolorSharedSlotGuides(group.getObjectByName(SLOT_GUIDES), palette);
  for (const object of group.children) {
    if (!(object instanceof THREE.Mesh) || object === pcb) continue;
    const part = object.name as keyof ModelPalette["parts"];
    const plastic = Object.prototype.hasOwnProperty.call(palette.parts, part);
    const color = plastic ? palette.parts[part] : ({
      "metal-stencil": palette.metalStencil,
      "screw-shafts": palette.hardware,
      "screw-heads": palette.hardware,
      "screw-sockets": palette.socket,
      nuts: palette.nut,
    } as Record<string, number>)[object.name];
    if (color === undefined) continue;
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    materials.forEach(material => {
      if (!(material instanceof THREE.MeshStandardMaterial)) return;
      material.color.setHex(color);
      if (plastic) {
        material.metalness = palette.plastic.metalness;
        material.roughness = palette.plastic.roughness;
      }
    });
  }
}

export function setJigVisibility(group: THREE.Group, pcb: boolean, stencil: boolean) {
  const state = getAppearance(group);
  state.requestedVisibility = [pcb, stencil];
  state.layers.forEach((layer, index) => {
    if (!layer) return;
    layer.transition = null;
    applyLayerAmount(layer, Number(state.requestedVisibility[index]), state);
  });
}

/** Continue a same-board layer fade on its replacement assembly without a visible snap. */
export function inheritJigVisibility(group: THREE.Group, previousGroup: THREE.Group) {
  const next = getAppearance(group);
  const previous = getAppearance(previousGroup);
  next.requestedVisibility = [...previous.requestedVisibility];
  next.layers.forEach((layer, index) => {
    if (!layer) return;
    const source = previous.layers[index];
    layer.transition = source?.transition ? { ...source.transition } : null;
    applyLayerAmount(layer, source?.amount ?? Number(next.requestedVisibility[index]), next);
  });
  return next.layers.some(layer => !!layer?.transition);
}

/** Fade only generated plastic pieces; layer and hardware materials stay untouched. */
export function setJigPartsOpacity(group: THREE.Group, names: readonly JigPartName[], opacity: number) {
  const state = getAppearance(group);
  const amount = THREE.MathUtils.clamp(Number.isFinite(opacity) ? opacity : 1, 0, 1);
  for (const name of names) {
    const part = state.parts.find(item => item.object.name === name);
    if (!part || part.opacity === amount) continue;
    part.opacity = amount;
    applyPartAppearance(part, state);
  }
}

/** Retarget from the last rendered amount when a switch is reversed mid-fade. */
export function animateJigVisibility(group: THREE.Group, pcb: boolean, stencil: boolean, now: number) {
  const state = getAppearance(group);
  state.requestedVisibility = [pcb, stencil];
  const { layers } = state;
  layers.forEach((layer, index) => {
    if (!layer) return;
    const to = Number(state.requestedVisibility[index]);
    const from = layer.amount;
    if (to === (layer.transition?.to ?? from)) return;
    if (to === from) {
      layer.transition = null;
      applyLayerAmount(layer, to, state);
      return;
    }
    layer.transition = { from, to, start: now, duration: Math.max(55, (to ? 185 : 145) * Math.abs(to - from)) };
  });
  return layers.some(layer => !!layer?.transition);
}

/** Advance only transitioning layers and tell the render loop when to stop. */
export function stepJigVisibility(group: THREE.Group, now: number) {
  const state = appearanceStates.get(group);
  if (!state) return false;
  const { layers } = state;
  for (const layer of layers) {
    if (!layer?.transition) continue;
    const { from, to, start, duration } = layer.transition;
    const progress = THREE.MathUtils.clamp((now - start) / duration, 0, 1);
    if (progress === 1) {
      layer.transition = null;
      applyLayerAmount(layer, to, state);
    } else {
      const eased = progress * progress * (3 - 2 * progress);
      applyLayerAmount(layer, THREE.MathUtils.lerp(from, to, eased), state);
    }
  }
  return layers.some(layer => !!layer?.transition);
}

const explosionStates = new WeakMap<THREE.Group, Array<{ object: THREE.Object3D; y: number; lift: number }>>();

/** Absolute offsets make repeated slider changes reversible without drift. */
export function setJigExplosion(group: THREE.Group, amount: number) {
  const progress = Number.isFinite(amount) ? THREE.MathUtils.clamp(amount, 0, 1) : 0;
  explosionStates.get(group)?.forEach(({ object, y, lift }) => {
    object.position.y = y + lift * progress;
  });
  group.updateMatrixWorld(true);
}

const sharedBoardStates = new WeakMap<THREE.Group, {
  carrier: THREE.Group;
  board: THREE.Object3D;
  positions: Record<JigPrintSide, BoardPlacement>;
  height: number;
  thickness: number;
}>();

function seatJigBoard(board: THREE.Object3D, side: JigPrintSide, height: number, thickness: number) {
  board.rotation.x = side === 'bottom' ? Math.PI : 0;
  board.position.y = side === 'bottom' ? height : height - thickness;
}

function placeJigBoard(carrier: THREE.Group, pose: BoardPlacement) {
  // Board +y is scene -z, so a counter-clockwise turn from above is +Y rotation.
  carrier.rotation.y = pose.quarter * Math.PI / 2;
  carrier.position.x = pose.x;
  carrier.position.z = -pose.y;
}

/** Both valid shared pockets face the same way on the physical sheet.
 * Moving the board in that fixed assembly needs no new mesh or texture. */
export function setSharedJigPrintingSide(group: THREE.Group, side: JigPrintSide): boolean {
  const state = sharedBoardStates.get(group);
  if (!state) return false;
  placeJigBoard(state.carrier, state.positions[side]);
  seatJigBoard(state.board, side, state.height, state.thickness);
  showSharedSlotSide(group.getObjectByName(SLOT_GUIDES), side);
  group.updateMatrixWorld(true);
  return true;
}

/** STL coordinates are already Y-up. Keep cached originals untouched. */
export function buildJigAssembly(
  parts: Record<"insert" | "base" | "cover", THREE.BufferGeometry>,
  options: AssemblyOptions,
) {
  const palette = options.palette ?? getModelPalette("classic");
  const group = new THREE.Group();
  group.name = "jig-assembly";
  const addPart = (name: keyof typeof parts) => {
    const mesh = new THREE.Mesh(parts[name].clone(), new THREE.MeshStandardMaterial({
      color: palette.parts[name], ...palette.plastic,
    }));
    mesh.name = name;
    group.add(mesh);
    return mesh;
  };
  addPart("insert");
  const base = addPart("base");
  // The generated base already has its nut recesses at Y=0. Do not flip it:
  // the recesses must open downwards, toward the tray.
  base.position.y = options.insertHeight - options.baseHeight;
  const sheetThickness = options.stencilSizeX && options.stencilSizeY ? ASSEMBLY_STENCIL_THICKNESS : 0;
  const sideUp = options.jigPrintSide ?? 'top';
  const placement = options.placement ?? options.sharedPositions?.[sideUp];
  addPart("cover").position.y = options.insertHeight + sheetThickness;

  if (options.pcbOutlinePoints && options.pcbOutlinePoints.length >= 3) {
    const thickness = options.pcbThickness ?? 1.6;
    const pcb = buildPcbPreview({
      outline: options.pcbOutlinePoints, holes: options.pcbOutlineHoles,
      thickness, topPads: options.stencilPadsTop, bottomPads: options.stencilPadsBottom,
      environmentMap: options.environmentMap,
      palette,
    });
    pcb.name = "pcb";
    seatJigBoard(pcb, sideUp, options.insertHeight, thickness);
    if (placement) {
      const carrier = new THREE.Group();
      carrier.name = "pcb-placement";
      placeJigBoard(carrier, placement);
      carrier.add(pcb);
      group.add(carrier);
      const top = options.sharedPositions?.top;
      const bottom = options.sharedPositions?.bottom;
      if (top && bottom && reflectionOnSheet(bottom, top) === 'top') {
        sharedBoardStates.set(group, { carrier, board: pcb, positions: { top: { ...top }, bottom: { ...bottom } },
          height: options.insertHeight, thickness });
      }
    } else group.add(pcb);
  }
  if (sheetThickness) {
    const width = options.stencilSizeX!, height = options.stencilSizeY!;
    const selectedPads = options.jigPrintSide === 'bottom'
      ? options.stencilPadsBottom ?? []
      : options.jigPrintSide === 'top' ? options.stencilPadsTop ?? []
        : options.stencilPadsTop?.length ? options.stencilPadsTop : options.stencilPadsBottom ?? [];
    const pads = options.sharedPositions
      ? STENCIL_SIDES.flatMap(side => {
        const pose = options.sharedPositions?.[side];
        if (!pose) return [];
        const source = side === 'top' ? options.stencilPadsTop : options.stencilPadsBottom;
        const placed = placeBoardPads(source ?? [], side, pose);
        // Each pose is in its own printing view. Put both aperture groups on
        // the physical sheet face that is currently up before drawing the mask.
        return orientBoardPads(placed, reflectionOnSheet(pose, placement));
      }) : placement ? placeBoardPads(selectedPads, sideUp, placement) : orientBoardPads(selectedPads, sideUp);
    const geometry = new THREE.PlaneGeometry(width, height);
    geometry.rotateX(-Math.PI / 2);
    const stencil = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({
      color: palette.metalStencil, roughness: 0.38, metalness: 0.45, side: THREE.DoubleSide,
      alphaMap: createStencilTexture(width, height, pads), alphaTest: 0.5,
    }));
    stencil.name = "metal-stencil";
    stencil.position.y = options.insertHeight + sheetThickness / 2;
    group.add(stencil);
    if (options.sharedPositions && options.pcbOutlinePoints) {
      const guides = buildSharedSlotGuides({ outline: options.pcbOutlinePoints, placements: options.sharedPositions,
        activeSide: sideUp, height: options.insertHeight + sheetThickness + .06, palette });
      if (guides) group.add(guides);
    }
  }

  // Only the perimeter holes receive screws. The four corner posts belong to
  // the tray STL and must stay hollow; fasteners never extend through the tray.
  const diameter = Number(options.screwSpec.slice(1)) || 3;
  const bottom = options.insertHeight - options.baseHeight + 0.2;
  const top = options.insertHeight + sheetThickness + options.topCoverHeight;
  const headHeight = diameter * 0.65;
  const metal = new THREE.MeshStandardMaterial({ color: palette.hardware, metalness: 0.8, roughness: 0.3 });
  const socket = new THREE.MeshStandardMaterial({ color: palette.socket, metalness: 0.5, roughness: 0.5 });
  const addInstances = (name: string, geometry: THREE.BufferGeometry, y: number, material = metal) => {
    const instances = new THREE.InstancedMesh(geometry, material, options.screwPositions.length);
    instances.name = name;
    const matrix = new THREE.Matrix4();
    options.screwPositions.forEach(([x, boardY], index) => {
      instances.setMatrixAt(index, matrix.makeTranslation(x, y, -boardY));
    });
    instances.instanceMatrix.needsUpdate = true;
    instances.computeBoundingSphere();
    group.add(instances);
  };
  if (options.screwPositions.length) {
    addInstances("screw-shafts", new THREE.CylinderGeometry(diameter / 2, diameter / 2, top - bottom, 16), (top + bottom) / 2);
    addInstances("screw-heads", new THREE.CylinderGeometry(diameter * 0.85, diameter * 0.85, headHeight, 24), top + headHeight / 2);
    addInstances("screw-sockets", new THREE.CylinderGeometry(diameter * 0.4, diameter * 0.4, 0.015, 6), top + headHeight, socket);
    if (options.useHexNut) {
      const radius = options.nutAcrossFlats / Math.sqrt(3);
      // Match the actual hex pocket, with an open bore rather than a solid hex prism.
      const shape = new THREE.Shape(Array.from({ length: 6 }, (_, i) =>
        new THREE.Vector2(radius * Math.cos(i * Math.PI / 3), radius * Math.sin(i * Math.PI / 3))));
      const bore = new THREE.Path();
      bore.absarc(0, 0, diameter * 0.52, 0, Math.PI * 2, true);
      shape.holes.push(bore);
      const geometry = new THREE.ExtrudeGeometry(shape, {
        depth: options.nutHeight, bevelEnabled: false, steps: 1, curveSegments: 16,
      });
      geometry.rotateX(-Math.PI / 2);
      geometry.translate(0, -options.nutHeight / 2, 0);
      const nutMetal = new THREE.MeshStandardMaterial({
        color: palette.nut, metalness: 0.65, roughness: 0.4,
        envMap: options.environmentMap ?? null, envMapIntensity: 0.65,
      });
      addInstances("nuts", geometry, options.insertHeight - options.baseHeight + options.nutHeight / 2, nutMetal);
    }
  } else {
    metal.dispose();
    socket.dispose();
  }
  parts.insert.computeBoundingBox();
  const size = parts.insert.boundingBox!.getSize(new THREE.Vector3());
  // Leave room for the nuts to clear both the tray and the base when exploded.
  const gap = Math.max(16, Math.max(size.x, size.z) * 0.14,
    options.baseHeight + options.topCoverHeight, 2 * Math.max(options.baseHeight, options.nutHeight) + 4);
  const levels: Record<string, number> = {
    insert: 0, pcb: 0.5, "pcb-placement": 0.5, base: 1, "metal-stencil": 2, [SLOT_GUIDES]: 2, cover: 3,
    "screw-shafts": 4, "screw-heads": 4, "screw-sockets": 4, nuts: 0.5,
  };
  explosionStates.set(group, group.children.map(object => ({ object, y: object.position.y, lift: gap * (levels[object.name] ?? 0) })));
  recolorJigAssembly(group, palette);
  group.updateMatrixWorld(true);
  return group;
}

/** Minimal assemblies with every material variant of the real one: opaque, and
 * translucent for layer fades and relief inspection. Three.js frees a shader
 * with its last material, so whoever compiles these keeps them to stay warm. */
export function buildAssemblyShaderWarmup(environmentMap: THREE.Texture | null, palette: ModelPalette): THREE.Group[] {
  const square: Array<[number, number]> = [[-5, -5], [5, -5], [5, 5], [-5, 5]];
  const pads: PadPolygon[] = [{ type: "rect", cx: 0, cy: 0, polarity: "D", parts: [{ polarity: "D", points: square }] }];
  return [false, true].map(translucent => {
    // Generated STL parts carry position and normal only; matching attributes
    // are required for the shader variant to be shared.
    const part = new THREE.BoxGeometry(1, 1, 1).toNonIndexed().deleteAttribute("uv");
    const group = buildJigAssembly({ insert: part, base: part, cover: part }, {
      insertHeight: 10, baseHeight: 4, topCoverHeight: 4, screwSpec: "M3", useHexNut: true, nutAcrossFlats: 5.5, nutHeight: 2.4,
      screwPositions: [[0, 0]], pcbOutlinePoints: square, stencilSizeX: 10, stencilSizeY: 10,
      stencilPadsTop: pads, stencilPadsBottom: pads, environmentMap, palette,
    });
    part.dispose();
    if (translucent) for (const state of getAppearance(group).parts) {
      state.opacity = 0.5;
      applyPartAppearance(state, getAppearance(group));
    }
    return group;
  });
}

/** Assembly owns its clones and fasteners, never the STL cache's geometry. */
export function disposeJigAssembly(group: THREE.Group) {
  explosionStates.delete(group);
  appearanceStates.delete(group);
  sharedBoardStates.delete(group);
  disposeSharedSlotGuides(group.getObjectByName(SLOT_GUIDES));
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  group.traverse(object => {
    if (!(object instanceof THREE.Mesh)) return;
    geometries.add(object.geometry);
    (Array.isArray(object.material) ? object.material : [object.material]).forEach(material => materials.add(material));
    if (object instanceof THREE.InstancedMesh) object.dispose();
  });
  geometries.forEach(geometry => geometry.dispose());
  materials.forEach(material => material.dispose());
  materials.forEach(material => {
    if (material instanceof THREE.MeshStandardMaterial) material.alphaMap?.dispose();
  });
}
