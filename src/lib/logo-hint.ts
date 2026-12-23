export const CLICKS_TO_UNLOCK = 10;

/** What the cursor beside the Logo says. The first clicks stay mysterious; the
 * exact count appears only near the end, when stopping would be a pity. */
export function logoHintLine(clicks: number): { key: string; left: number } {
  const left = Math.max(0, CLICKS_TO_UNLOCK - clicks);
  if (clicks <= 0) return { key: 'skin.hintInvite', left };
  if (clicks < 4) return { key: 'skin.hintMore', left };
  if (clicks < 7) return { key: 'skin.hintCharge', left };
  return { key: left ? 'skin.hintAlmost' : 'skin.hintNow', left };
}
