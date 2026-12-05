import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { buildSharedSlotGuides, createSharedSlotPicker, disposeSharedSlotGuides, layoutSlotBadge, slotBadgeSide } from '../jig-slot-guides';

function fixture() {
  // The missing upper-right corner distinguishes the rendered fill from its box.
  const guides = buildSharedSlotGuides({ outline: [[-4, -4], [4, -4], [4, -1], [-1, -1], [-1, 4], [-4, 4]],
    placements: { top: { x: -14, y: 0, quarter: 0 }, bottom: { x: 17, y: 0, quarter: 0 } }, activeSide: 'top', height: 8 })!;
  const parent = new THREE.Group();
  parent.add(guides);
  return { guides, parent };
}
function rayAt(x: number, z: number) {
  return new THREE.Raycaster(new THREE.Vector3(x, 40, z), new THREE.Vector3(0, -1, 0));
}

describe('shared tray slot picking', () => {
  it('places the label on each real L-shaped slot rather than its missing corner', () => {
    const { guides, parent } = fixture();
    const pick = createSharedSlotPicker();
    try {
      expect(pick(guides, rayAt(-14, 0))).toBeNull();
      for (const side of ['top', 'bottom']) {
        const anchor = guides.getObjectByName(`pcb-slot-${side}`)!.userData.anchor as THREE.Vector3;
        expect(pick(guides, rayAt(anchor.x, anchor.z), parent)).toBe(side);
      }
    } finally { disposeSharedSlotGuides(guides); }
  });

  it('keeps the centred anchor of a rectangular slot', () => {
    const guides = buildSharedSlotGuides({ outline: [[-4, -3], [4, -3], [4, 3], [-4, 3]],
      placements: { top: { x: -14, y: 3, quarter: 0 }, bottom: null }, activeSide: 'top', height: 8 })!;
    try {
      const anchor = guides.getObjectByName('pcb-slot-top')!.userData.anchor as THREE.Vector3;
      expect(anchor.x).toBeCloseTo(-14);
      expect(anchor.z).toBeCloseTo(-3);
    } finally { disposeSharedSlotGuides(guides); }
  });

  it('picks both filled footprints without selecting their open corners or the space between slots', () => {
    const { guides } = fixture();
    const pick = createSharedSlotPicker();
    try {
      expect(pick(guides, rayAt(-17, 0))).toBe('top');
      expect(pick(guides, rayAt(14, 0))).toBe('bottom');
      expect(pick(guides, rayAt(-12, -2))).toBeNull();
      expect(pick(guides, rayAt(4, 0))).toBeNull();
      expect(rayAt(-17, 0).intersectObject(guides, true)).toEqual([]);
    } finally { disposeSharedSlotGuides(guides); }
  });

  it('picks with rotated and translated parent matrices at the real explosion height', () => {
    const { guides, parent } = fixture();
    const pick = createSharedSlotPicker();
    // World hit after a parent yaw and left/right translation. No render flush
    // has propagated the transform to the geometry yet.
    parent.rotation.y = Math.PI / 2;
    parent.position.set(11, 4, -5);
    guides.position.y = 17;
    const ray = rayAt(11, 12);
    ray.far = 20; // Reach y=21, but not the pre-explosion y=12.
    try {
      expect(pick(guides, ray)).toBe('top');
      guides.position.y = 8;
      expect(pick(guides, ray)).toBeNull();
    } finally { disposeSharedSlotGuides(guides); }
  });

  it('ignores disabled picking and hidden groups, ancestors or fills', () => {
    const { guides, parent } = fixture();
    const pick = createSharedSlotPicker();
    const ray = rayAt(-17, 0);
    const slot = guides.getObjectByName('pcb-slot-top')!;
    const fill = slot.children.find(child => child instanceof THREE.Mesh)! as THREE.Mesh<THREE.ShapeGeometry, THREE.MeshBasicMaterial>;
    try {
      expect(pick(undefined, ray)).toBeNull();
      expect(pick(guides, ray, null, false)).toBeNull();
      parent.visible = false;
      expect(pick(guides, ray)).toBeNull();
      parent.visible = true;
      slot.visible = false;
      expect(pick(guides, ray)).toBeNull();
      slot.visible = true;
      fill.visible = false;
      expect(pick(guides, ray)).toBeNull();
      fill.visible = true;
      fill.material.visible = false;
      expect(pick(guides, ray)).toBeNull();
      fill.material.visible = true;
      fill.layers.set(2);
      expect(pick(guides, ray)).toBeNull();
    } finally { disposeSharedSlotGuides(guides); }
  });

  it('chooses the nearer slot surface when projected outlines temporarily overlap', () => {
    const { guides } = fixture();
    const pick = createSharedSlotPicker();
    const rear = guides.getObjectByName('pcb-slot-bottom')!;
    rear.position.set(-31, 3, 0);
    try {
      expect(pick(guides, rayAt(-17, 0))).toBe('bottom');
    } finally { disposeSharedSlotGuides(guides); }
  });

  it('rejects only an opaque nearer face from the visible assembly', () => {
    const { guides, parent } = fixture();
    const pick = createSharedSlotPicker();
    const ray = rayAt(-17, 0);
    const block = new THREE.Mesh(new THREE.BoxGeometry(8, 2, 8), new THREE.MeshBasicMaterial());
    block.position.set(-17, 12, 0);
    const layer = new THREE.Group();
    layer.add(block);
    parent.add(layer);
    try {
      expect(pick(guides, ray, parent)).toBeNull();
      expect(ray.far).toBe(Infinity);
      block.material.transparent = true;
      block.material.opacity = .18;
      block.material.depthWrite = false;
      expect(pick(guides, ray, parent)).toBe('top');
      block.material.opacity = 1;
      block.material.depthWrite = true;
      layer.visible = false;
      expect(pick(guides, ray, parent)).toBe('top');
      layer.visible = true;
      block.position.y = 3;
      expect(pick(guides, ray, parent)).toBe('top');
    } finally {
      block.geometry.dispose();
      block.material.dispose();
      disposeSharedSlotGuides(guides);
    }
  });
});


describe('slot label keeps its full measured size within the visible preview', () => {
  const area = { left: 145, top: 0, right: 635, bottom: 400 };
  const badge = { width: 104, height: 25 };
  it('centres the label above the anchor when there is room', () => {
    expect(layoutSlotBadge(310, 100, badge, area)).toEqual({ left: 258, top: 66 });
  });
  it('moves below a high anchor and keeps the actual label away from both sides', () => {
    expect(layoutSlotBadge(151, 12, badge, area)).toEqual({ left: 151, top: 21 });
    expect(layoutSlotBadge(630, 399, badge, area)).toEqual({ left: 525, top: 365 });
  });
  it('contains a wrapped label when even its preferred vertical side is too small', () => {
    expect(layoutSlotBadge(206, 18, { width: 108, height: 35 },
      { left: 145, top: 0, right: 265, bottom: 51 })).toEqual({ left: 151, top: 10 });
  });
});


it('keeps a pinned slot while the pointer crosses the other slot', () => {
  expect(slotBadgeSide('top', 'bottom')).toBe('top');
  expect(slotBadgeSide('bottom', 'top')).toBe('bottom');
  expect(slotBadgeSide(null, 'bottom')).toBe('bottom');
  expect(slotBadgeSide(null, null)).toBeNull();
});
