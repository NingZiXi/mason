import { describe, expect, it } from 'vitest';
import { previewPixelRatio } from '../preview-render-quality';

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
