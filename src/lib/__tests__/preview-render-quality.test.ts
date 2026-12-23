import { afterEach, describe, expect, it, vi } from 'vitest';
import { previewAntialias, previewPixelRatio } from '../preview-render-quality';

describe('preview drawing buffer quality', () => {
  it('keeps a Retina low-power Mac at a small buffer', () => {
    expect(previewPixelRatio({ devicePixelRatio: 2, hardwareConcurrency: 8, platform: 'MacIntel' })).toBe(1.25);
  });
  it('does not upscale a standard display', () => {
    expect(previewPixelRatio({ devicePixelRatio: 1, hardwareConcurrency: 16, platform: 'Win32' })).toBe(1);
  });
  it('caps a capable HiDPI display without removing detail', () => {
    expect(previewPixelRatio({ devicePixelRatio: 3, hardwareConcurrency: 16, platform: 'Win32' })).toBe(1.5);
  });
});

describe('current display defaults', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('reads the pixel ratio from window, not navigator', () => {
    vi.stubGlobal('devicePixelRatio', 1.5);
    vi.stubGlobal('navigator', { hardwareConcurrency: 16, platform: 'Win32' });
    expect(previewPixelRatio()).toBe(1.5);
    expect(previewAntialias()).toBe(true);
  });
  it('keeps antialiasing on capable 1x displays and drops it on low-power devices', () => {
    expect(previewAntialias({ devicePixelRatio: 1, hardwareConcurrency: 16, platform: 'Win32' })).toBe(true);
    expect(previewAntialias({ devicePixelRatio: 2, hardwareConcurrency: 8, platform: 'MacIntel' })).toBe(false);
    expect(previewAntialias({ devicePixelRatio: 1, hardwareConcurrency: 4, platform: 'Win32' })).toBe(false);
  });
});
