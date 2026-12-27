import { describe, expect, it } from 'vitest';
import { serializeStencilDxf, type AperturePolygon } from '../stencil-dxf';

const square: AperturePolygon = {
  outer: [[0, 0], [2, 0], [2, 1], [0, 1], [0, 0]],
  holes: [],
};

describe('DXF stencil aperture export', () => {
  it('writes millimeter units and a closed contour without a duplicate endpoint', () => {
    const dxf = serializeStencilDxf([square]);
    expect(dxf).toContain('$INSUNITS\r\n70\r\n4');
    expect(dxf).toContain('0\r\nLWPOLYLINE\r\n100\r\nAcDbEntity\r\n8\r\nPASTE_OPENINGS\r\n100\r\nAcDbPolyline\r\n90\r\n4\r\n70\r\n1');
    expect(dxf.match(/\r\n0\r\nLWPOLYLINE\r\n/g)).toHaveLength(1);
    expect(dxf).toContain('10\r\n2\r\n20\r\n1');
    expect(dxf.endsWith('0\r\nEOF\r\n')).toBe(true);
  });

  it('exports interior rings as closed laser paths too', () => {
    const polygon: AperturePolygon = {
      ...square,
      holes: [[[0.5, 0.25], [1.5, 0.25], [1.5, 0.75], [0.5, 0.75], [0.5, 0.25]]],
    };
    const dxf = serializeStencilDxf([polygon]);
    expect(dxf.match(/\r\n0\r\nLWPOLYLINE\r\n/g)).toHaveLength(2);
    expect(dxf.match(/\r\n90\r\n4\r\n70\r\n1\r\n/g)).toHaveLength(2);
  });

  it('puts the sheet outline last, on its own declared layer', () => {
    const plain = serializeStencilDxf([square]);
    expect(plain).not.toContain('SHEET_OUTLINE');
    const dxf = serializeStencilDxf([square], [[-10, -8], [10, -8], [10, 8], [-10, 8]]);
    expect(dxf).toContain('2\r\nLAYER\r\n70\r\n2');
    expect(dxf).toContain('0\r\nLAYER\r\n2\r\nSHEET_OUTLINE');
    expect(dxf.lastIndexOf('8\r\nSHEET_OUTLINE')).toBeGreaterThan(dxf.lastIndexOf('8\r\nPASTE_OPENINGS'));
  });

  it('rejects an empty stencil export', () => {
    expect(() => serializeStencilDxf([])).toThrow('No stencil apertures');
  });

  it('rejects a degenerate contour', () => {
    expect(() => serializeStencilDxf([{ outer: [[0, 0], [1, 0]], holes: [] }])).toThrow('at least three');
  });

  it('rejects non-finite coordinates', () => {
    expect(() => serializeStencilDxf([{ outer: [[0, 0], [1, 0], [Number.NaN, 1]], holes: [] }])).toThrow('finite vertices');
  });
});
