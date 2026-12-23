import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { linkShaders } from '../preview-warmup';
import { buildAssemblyShaderWarmup, disposeJigAssembly } from '../jig-assembly';
import { getModelPalette } from '../model-palette';

function setup(program?: { isReady(): boolean }) {
  const material = new THREE.MeshBasicMaterial();
  const setRenderTarget = vi.fn();
  const compile = vi.fn(() => new Set([material]));
  const renderer = { getRenderTarget: () => null, setRenderTarget, compile,
    properties: { get: () => ({ currentProgram: program }) } } as unknown as THREE.WebGLRenderer;
  return { renderer, setRenderTarget, compile };
}
const camera = new THREE.PerspectiveCamera();

describe('preview shader warm-up', () => {
  it('waits for the driver and restores the render target straight away', async () => {
    const isReady = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const { renderer, setRenderTarget } = setup({ isReady });
    const target = {} as THREE.WebGLRenderTarget;
    const linked = linkShaders(renderer, new THREE.Group(), camera, () => false, undefined, target);
    expect(setRenderTarget.mock.calls).toEqual([[target], [null]]);
    expect(await linked).toBe(true);
    expect(isReady).toHaveBeenCalledTimes(2);
  });

  it('restores the render target when compiling throws', async () => {
    const { renderer, setRenderTarget, compile } = setup();
    compile.mockImplementation(() => { throw new Error('context lost'); });
    await expect(linkShaders(renderer, new THREE.Group(), camera, () => false)).rejects.toThrow('context lost');
    expect(setRenderTarget).toHaveBeenLastCalledWith(null);
  });

  it('stops when the preview unmounts and tolerates disposed materials', async () => {
    expect(await linkShaders(setup({ isReady: () => false }).renderer, new THREE.Group(), camera, () => true)).toBe(false);
    expect(await linkShaders(setup().renderer, new THREE.Group(), camera, () => false)).toBe(true);
  });

  it('covers opaque and translucent assembly materials', () => {
    const groups = buildAssemblyShaderWarmup(null, getModelPalette('classic'));
    const transparent = groups.map(group => (group.getObjectByName('cover') as THREE.Mesh<THREE.BufferGeometry, THREE.Material>).material.transparent);
    expect(transparent).toEqual([false, true]);
    expect(groups[0].getObjectByName('nuts')).toBeDefined();
    groups.forEach(disposeJigAssembly);
  });
});
