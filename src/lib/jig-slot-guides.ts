import * as THREE from 'three';
import { orientBoardRing, type JigPrintSide } from './component-relief';
import { getModelPalette, type ModelPalette } from './model-palette';
import { pointInPolygon } from './gerber/geometry';
import { isValidPlacement, placeBoardRing, STENCIL_SIDES, type BoardPlacement, type StencilPlacementPlans } from './stencil-placement';

export const SLOT_GUIDES = 'pcb-slot-guides';
type SlotFill = THREE.Mesh<THREE.ShapeGeometry, THREE.MeshBasicMaterial>;
const slotFills = new WeakMap<THREE.Object3D, Partial<Record<JigPrintSide, SlotFill>>>();

/** Each pose prints on its own sheet face. Map peer openings and slot guides
 * into the same physical orientation as the active stencil. */
export function reflectionOnSheet(pose: BoardPlacement, sheetUp: BoardPlacement | null | undefined): JigPrintSide {
  return !!pose.stencilFlipped === !!sheetUp?.stencilFlipped ? 'top' : 'bottom';
}

type Ring = ReadonlyArray<readonly [number, number]>;

// A rectangular centre is ideal, unless it falls into the missing corner of
// a concave outline. Reuse the tessellated fill to pick a point inside it once.
function slotAnchor(geometry: THREE.ShapeGeometry, ring: Array<[number, number]>) {
  geometry.computeBoundingBox();
  const center = geometry.boundingBox!.getCenter(new THREE.Vector3());
  if (pointInPolygon(center.x, -center.z, ring)) return center;
  const vertices = geometry.getAttribute('position');
  const indices = geometry.getIndex();
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const ab = new THREE.Vector3(), ac = new THREE.Vector3();
  let maxArea = 0;
  for (let i = 0, count = indices?.count ?? vertices.count; i + 2 < count; i += 3) {
    a.fromBufferAttribute(vertices, indices?.getX(i) ?? i);
    b.fromBufferAttribute(vertices, indices?.getX(i + 1) ?? i + 1);
    c.fromBufferAttribute(vertices, indices?.getX(i + 2) ?? i + 2);
    const area = ab.subVectors(b, a).cross(ac.subVectors(c, a)).lengthSq();
    if (area <= maxArea) continue;
    maxArea = area;
    center.copy(a).add(b).add(c).multiplyScalar(1 / 3);
  }
  return center;
}

export function slotBadgeSide(pinned: JigPrintSide | null, hovered: JigPrintSide | null) {
  return pinned ?? hovered;
}

export const SLOT_BADGE_INSET = 6;
const SLOT_BADGE_GAP = 9;

/** Place the measured badge in the visible part of its translated scene. */
export function layoutSlotBadge(x: number, y: number, size: { width: number; height: number },
  area: { left: number; right: number; top: number; bottom: number }) {
  const minX = area.left + SLOT_BADGE_INSET, minY = area.top + SLOT_BADGE_INSET;
  const maxX = area.right - SLOT_BADGE_INSET - size.width, maxY = area.bottom - SLOT_BADGE_INSET - size.height;
  const above = y - SLOT_BADGE_GAP - size.height;
  return {
    left: THREE.MathUtils.clamp(x - size.width / 2, minX, Math.max(minX, maxX)),
    top: THREE.MathUtils.clamp(above >= minY ? above : y + SLOT_BADGE_GAP, minY, Math.max(minY, maxY)),
  };
}

export function buildSharedSlotGuides({ outline, placements, activeSide, height, palette = getModelPalette('classic') }: {
  outline: Ring;
  placements: StencilPlacementPlans;
  activeSide: JigPrintSide;
  height: number;
  palette?: ModelPalette;
}): THREE.Group | null {
  const activePose = placements[activeSide];
  if (outline.length < 3 || !isValidPlacement(activePose)) return null;
  const guides = new THREE.Group();
  guides.name = SLOT_GUIDES;
  guides.userData.activeSide = activeSide;
  guides.position.y = height;
  const fills: Partial<Record<JigPrintSide, SlotFill>> = {};
  slotFills.set(guides, fills);
  for (const side of STENCIL_SIDES) {
    const pose = placements[side];
    if (!isValidPlacement(pose)) continue;
    const ring = orientBoardRing(placeBoardRing(outline, side, pose), reflectionOnSheet(pose, activePose));
    const active = side === activeSide;
    const color = palette.selection[side === 'top' ? 'a' : 'b'];
    const sideGroup = new THREE.Group();
    sideGroup.name = `pcb-slot-${side}`;
    const fillGeometry = new THREE.ShapeGeometry(new THREE.Shape(ring.map(([x, y]) => new THREE.Vector2(x, y))));
    fillGeometry.rotateX(-Math.PI / 2);
    sideGroup.userData.anchor = slotAnchor(fillGeometry, ring);
    const fill = new THREE.Mesh(fillGeometry, new THREE.MeshBasicMaterial({ color, opacity: active ? .08 : .2,
      side: THREE.DoubleSide, transparent: true, depthWrite: false }));
    fills[side] = fill;
    fill.renderOrder = 3;
    fill.raycast = () => undefined;
    sideGroup.add(fill);
    const linePoints = [...ring, ring[0]].map(([x, y]) => new THREE.Vector3(x, .025, -y));
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(linePoints),
      new THREE.LineBasicMaterial({ color, opacity: active ? 1 : .55, transparent: true, depthWrite: false }));
    line.renderOrder = 4;
    line.raycast = () => undefined;
    sideGroup.add(line);
    guides.add(sideGroup);
  }
  return guides;
}

function solidDepthMaterial(material: THREE.Material) {
  return material.visible && material.depthWrite && material.colorWrite && material.opacity >= .99
    // The metal sheet and PCB pad texture surfaces have alpha-cut holes;
    // raycasting their full plane would incorrectly hide the guide there.
    && material.alphaTest === 0;
}

function hidesSlot(object: THREE.Object3D, guides: THREE.Object3D, raycaster: THREE.Raycaster, hits: THREE.Intersection[]): boolean {
  if (object === guides || !object.visible) return false;
  if (object instanceof THREE.Mesh && object.layers.test(raycaster.layers)) {
    const material = object.material as THREE.Material | THREE.Material[];
    const materials = Array.isArray(material) ? material : null;
    if (materials ? materials.some(solidDepthMaterial) : solidDepthMaterial(material as THREE.Material)) {
      object.raycast(raycaster, hits);
      const blocked = hits.some(hit => !materials || solidDepthMaterial(materials[hit.face?.materialIndex ?? 0]));
      hits.length = 0;
      if (blocked) return true;
    }
  }
  for (const child of object.children) {
    if (hidesSlot(child, guides, raycaster, hits)) return true;
  }
  return false;
}

/** Slot picking deliberately bypasses the fills' disabled ordinary raycast.
 * With an optional assembly, test nearer opaque solids only after a guide hit. */
export function createSharedSlotPicker() {
  const hits: THREE.Intersection[] = [];
  return (guides: THREE.Object3D | null | undefined, raycaster: THREE.Raycaster,
    occludersRoot?: THREE.Object3D | null, enabled = true): JigPrintSide | null => {
    if (!enabled || !guides) return null;
    const fills = slotFills.get(guides);
    if (!fills) return null;
    for (let object: THREE.Object3D | null = guides; object; object = object.parent) {
      if (!object.visible) return null;
    }
    guides.updateWorldMatrix(true, true);
    let nearest: JigPrintSide | null = null;
    let distance = Infinity;
    for (const side of STENCIL_SIDES) {
      const mesh = fills[side];
      if (!mesh?.visible || !mesh.parent?.visible || !mesh.material.visible || mesh.material.opacity <= 0
        || !mesh.layers.test(raycaster.layers)) continue;
      THREE.Mesh.prototype.raycast.call(mesh, raycaster, hits);
      for (const hit of hits) {
        if (hit.distance >= distance) continue;
        distance = hit.distance;
        nearest = side;
      }
      hits.length = 0;
    }
    if (nearest && occludersRoot && distance - .002 >= raycaster.near) {
      const far = raycaster.far;
      // Reuse the caller's range, but never test the slot face itself or other
      // coplanar decoration. Restore it even if a custom raycast throws.
      raycaster.far = Math.min(far, distance - .002);
      try {
        occludersRoot.updateWorldMatrix(true, true);
        if (hidesSlot(occludersRoot, guides, raycaster, hits)) return null;
      } finally { raycaster.far = far; }
    }
    return nearest;
  };
}

export function showSharedSlotSide(guides: THREE.Object3D | undefined, activeSide: JigPrintSide) {
  if (!guides) return;
  guides.userData.activeSide = activeSide;
  for (const side of STENCIL_SIDES) {
    const active = side === activeSide;
    guides.getObjectByName(`pcb-slot-${side}`)?.traverse(object => {
      if (object instanceof THREE.Mesh && object.material instanceof THREE.MeshBasicMaterial) object.material.opacity = active ? .08 : .2;
      if (object instanceof THREE.Line && object.material instanceof THREE.LineBasicMaterial) object.material.opacity = active ? 1 : .55;
    });
  }
}

export function recolorSharedSlotGuides(guides: THREE.Object3D | undefined, palette: ModelPalette) {
  for (const side of STENCIL_SIDES) {
    const color = palette.selection[side === 'top' ? 'a' : 'b'];
    guides?.getObjectByName(`pcb-slot-${side}`)?.traverse(object => {
      if (object instanceof THREE.Mesh || object instanceof THREE.Line) {
        const material: unknown = object.material;
        if (material instanceof THREE.MeshBasicMaterial || material instanceof THREE.LineBasicMaterial) material.color.setHex(color);
      }
    });
  }
}

export function disposeSharedSlotGuides(guides: THREE.Object3D | null | undefined) {
  if (!guides) return;
  slotFills.delete(guides);
  guides.removeFromParent();
  guides.traverse(object => {
    if (!(object instanceof THREE.Mesh || object instanceof THREE.Line)) return;
    object.geometry.dispose();
    if (Array.isArray(object.material)) object.material.forEach(material => material.dispose());
    else object.material.dispose();
  });
}
