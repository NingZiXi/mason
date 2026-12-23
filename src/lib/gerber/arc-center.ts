const TWO_PI = Math.PI * 2;

export interface ArcParams {
  cx: number;
  cy: number;
  ccw: boolean;
  r: number;
}

/**
 * 计算圆弧圆心。
 * G75: I/J 为带符号相对偏移,直接得圆心。
 * G74: I/J 无符号,圆心在 4 个象限候选中选使弧 ≤90° 且方向正确的那个。
 * 返回 null 表示退化(按直线处理)。
 */
export function arcCenter(
  x1: number, y1: number, x2: number, y2: number,
  i: number, j: number, ccw: boolean, multiQuadrant: boolean
): ArcParams | null {
  if (multiQuadrant) {
    const cx = x1 + i;
    const cy = y1 + j;
    const r = Math.hypot(x1 - cx, y1 - cy);
    if (r < 1e-9) return null;
    return { cx, cy, ccw, r };
  }
  // G74: 候选圆心
  const ai = Math.abs(i);
  const aj = Math.abs(j);
  if (ai < 1e-9 && aj < 1e-9) return null;
  const candidates: Array<[number, number]> = [
    [x1 + ai, y1 + aj],
    [x1 + ai, y1 - aj],
    [x1 - ai, y1 + aj],
    [x1 - ai, y1 - aj],
  ];
  for (const [cx, cy] of candidates) {
    const r1 = Math.hypot(x1 - cx, y1 - cy);
    const r2 = Math.hypot(x2 - cx, y2 - cy);
    if (r1 < 1e-9 || Math.abs(r1 - r2) > Math.max(0.05, r1 * 0.05)) continue;
    // 计算扫过角度(有向)
    const a1 = Math.atan2(y1 - cy, x1 - cx);
    const a2 = Math.atan2(y2 - cy, x2 - cx);
    let sweep = a2 - a1;
    if (ccw && sweep < 0) sweep += TWO_PI;
    if (!ccw && sweep > 0) sweep -= TWO_PI;
    const absSweep = Math.abs(sweep);
    // 单象限:扫角 ≤ 90°(+容差)
    if (absSweep <= Math.PI / 2 + 0.02) {
      return { cx, cy, ccw, r: r1 };
    }
  }
  return null;
}
