import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { createLaserStencilPreviewGeometry } from '../laser-stencil-preview';

describe('flat laser stencil preview', () => {
  it('creates a sheet with the selected foil thickness and aperture cutouts', () => {
    const geometry = createLaserStencilPreviewGeometry([{
      outer: [[-2, -1], [2, -1], [2, 1], [-2, 1]],
      holes: [[[0.5, 0.5], [1, 0.5], [1, 1], [0.5, 1]]],
    }], 40, 30, 0.2);
    geometry.computeBoundingBox();
    expect(geometry.boundingBox?.max.x).toBeCloseTo(20);
    expect(geometry.boundingBox?.min.x).toBeCloseTo(-20);
    expect(geometry.boundingBox?.max.z).toBeCloseTo(15);
    expect(geometry.boundingBox?.min.z).toBeCloseTo(-15);
    expect(geometry.boundingBox?.max.y! - geometry.boundingBox?.min.y!).toBeCloseTo(0.2);
    expect(geometry.getAttribute('position').count).toBeGreaterThan(0);
    const raycaster = new THREE.Raycaster();
    raycaster.set(new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, -1, 0));
    expect(raycaster.intersectObject(new THREE.Mesh(geometry)).length).toBe(0);
    raycaster.set(new THREE.Vector3(5, 1, 5), new THREE.Vector3(0, -1, 0));
    expect(raycaster.intersectObject(new THREE.Mesh(geometry)).length).toBeGreaterThan(0);
    raycaster.set(new THREE.Vector3(0.75, 1, -0.75), new THREE.Vector3(0, -1, 0));
    expect(raycaster.intersectObject(new THREE.Mesh(geometry)).length).toBeGreaterThan(0);
    geometry.dispose();
  });

  it('follows the real sheet outline when one is given', () => {
    const geometry = createLaserStencilPreviewGeometry([], 40, 30, 0.2, [[-50, -45], [50, -45], [50, 45], [-50, 45]]);
    geometry.computeBoundingBox();
    expect(geometry.boundingBox?.max.x).toBeCloseTo(50);
    expect(geometry.boundingBox?.max.z).toBeCloseTo(45);
    geometry.dispose();
  });

  it('rejects invalid sheet sizes', () => {
    expect(() => createLaserStencilPreviewGeometry([], 0, 20, 0.2)).toThrow('positive and finite');
  });
});
