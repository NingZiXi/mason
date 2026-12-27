import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { AperturePolygon } from './stencil-dxf';

function addRing(path: THREE.Path, ring: readonly (readonly [number, number])[]) {
  if (ring.length < 3) return false;
  path.moveTo(ring[0][0], ring[0][1]);
  for (let i = 1; i < ring.length; i++) path.lineTo(ring[i][0], ring[i][1]);
  path.closePath();
  return true;
}

/** Build a thin, flat sheet preview with the same aperture contours used by DXF export. */
export function createLaserStencilPreviewGeometry(
  openings: readonly AperturePolygon[], width: number, height: number, thickness: number,
  outline?: readonly (readonly [number, number])[],
): THREE.BufferGeometry {
  if (![width, height, thickness].every(Number.isFinite) || width <= 0 || height <= 0 || thickness <= 0) {
    throw new Error('Laser stencil preview dimensions must be positive and finite');
  }
  const sheet = new THREE.Shape();
  if (!outline || !addRing(sheet, outline)) {
    sheet.moveTo(-width / 2, -height / 2);
    sheet.lineTo(width / 2, -height / 2);
    sheet.lineTo(width / 2, height / 2);
    sheet.lineTo(-width / 2, height / 2);
    sheet.closePath();
  }
  const islandShapes: THREE.Shape[] = [];
  for (const aperture of openings) {
    const cutout = new THREE.Path();
    if (addRing(cutout, aperture.outer)) sheet.holes.push(cutout);
    for (const ring of aperture.holes) {
      const island = new THREE.Shape();
      if (addRing(island, ring)) islandShapes.push(island);
    }
  }
  const options = { depth: thickness, bevelEnabled: false, curveSegments: 4 };
  const base = new THREE.ExtrudeGeometry(sheet, options);
  const islands = islandShapes.map(shape => new THREE.ExtrudeGeometry(shape, options));
  const combined = islands.length ? mergeGeometries([base, ...islands], false) : base;
  if (!combined) {
    base.dispose();
    islands.forEach(geometry => geometry.dispose());
    throw new Error('Could not combine laser stencil preview geometry');
  }
  if (combined !== base) {
    base.dispose();
    islands.forEach(geometry => geometry.dispose());
  }
  // Keep sheet coordinates in X/Z with its real foil thickness along Y.
  combined.rotateX(-Math.PI / 2);
  combined.computeVertexNormals();
  return combined;
}
