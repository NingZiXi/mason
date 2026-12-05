import { describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { nativeDropHits, photoDropPath, readDroppedImage } from '../photo-file-drop';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

describe('dropping a photo into the stencil dialog', () => {
  it('finds a supported raster image among dropped paths, without treating Gerber or links as photos', () => {
    expect(photoDropPath(['C:\\Files\\board.zip', 'C:\\Files\\钢网.JPG', '/tmp/other.png'])).toBe('C:\\Files\\钢网.JPG');
    expect(photoDropPath(['/tmp/panel.gbr', '/tmp/stencil.svg', '/tmp/'])).toBeUndefined();
  });

  it.each([1, 1.25, 2])('tests the visible dialog at the correct coordinates on scale %s', scale => {
    const child = {} as Element;
    const dialog = { contains: vi.fn(element => element === child) } as unknown as HTMLElement;
    const hit = vi.fn((x: number, y: number) => x === 180 && y === 90 ? child : null);
    expect(nativeDropHits(dialog, { x: 180 * scale, y: 90 * scale }, scale, hit)).toBe(true);
    expect(nativeDropHits(dialog, { x: 5, y: 8 }, scale, hit)).toBe(false);
    expect(nativeDropHits(null, { x: 180 * scale, y: 90 * scale }, scale, hit)).toBe(false);
  });

  it.each(['binary', 'fallback'] as const)('delivers unchanged image bytes from the %s native bridge', async transport => {
    const bytes = Uint8Array.of(0xff, 0xd8, 0xff, 0xdb, 0, 1);
    vi.mocked(invoke).mockResolvedValueOnce(transport === 'binary' ? bytes.buffer : [...bytes]);
    const file = await readDroppedImage('C:\\samples\\钢网.JPEG');
    expect(file.name).toBe('钢网.JPEG');
    expect(file.type).toBe('image/jpeg');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
  });
});
