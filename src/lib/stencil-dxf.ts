export interface AperturePolygon {
  outer: readonly (readonly [number, number])[];
  holes: readonly (readonly (readonly [number, number])[])[];
}

const LAYER = 'PASTE_OPENINGS';

function contourEntities(ring: readonly (readonly [number, number])[]): string[] {
  const vertices = ring.length > 1 && ring[0][0] === ring[ring.length - 1][0]
      && ring[0][1] === ring[ring.length - 1][1]
    ? ring.slice(0, -1)
    : ring;
  if (vertices.length < 3 || vertices.some(([x, y]) => !Number.isFinite(x) || !Number.isFinite(y))) {
    throw new Error('DXF aperture contours require at least three finite vertices');
  }
  return [
    '0', 'LWPOLYLINE', '100', 'AcDbEntity', '8', LAYER,
    '100', 'AcDbPolyline', '90', String(vertices.length), '70', '1',
    ...vertices.flatMap(([x, y]) => ['10', formatCoordinate(x), '20', formatCoordinate(y)]),
  ];
}

function formatCoordinate(value: number): string {
  const rounded = Number(value.toFixed(6));
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

/** Serialize final steel-stencil openings as closed, millimeter DXF cut paths. */
export function serializeStencilDxf(openings: readonly AperturePolygon[]): string {
  if (!openings.length) throw new Error('No stencil apertures are available for DXF export');
  const entities: string[] = [];
  for (const polygon of openings) {
    entities.push(...contourEntities(polygon.outer));
    for (const hole of polygon.holes) entities.push(...contourEntities(hole));
  }
  return [
    '0', 'SECTION', '2', 'HEADER',
    '9', '$ACADVER', '1', 'AC1015',
    '9', '$INSUNITS', '70', '4',
    '0', 'ENDSEC',
    '0', 'SECTION', '2', 'TABLES',
    '0', 'TABLE', '2', 'LAYER', '70', '1',
    '0', 'LAYER', '2', LAYER, '70', '0', '62', '7', '6', 'CONTINUOUS',
    '0', 'ENDTAB', '0', 'ENDSEC',
    '0', 'SECTION', '2', 'ENTITIES', ...entities,
    '0', 'ENDSEC', '0', 'EOF', '',
  ].join('\r\n');
}
