type Pointer = Pick<PointerEvent, 'clientX' | 'clientY' | 'pointerId' | 'button' | 'buttons' | 'isPrimary'>;
export type SlotPointerPoint = readonly [number, number];

/** OrbitControls owns pressed pointers. Only an unmoved primary press may pick a slot. */
export function trackSlotPress() {
  let start: Pointer | null = null;
  const cancel = () => { start = null; };
  function samePoint(e: Pointer) {
    return !!start && start.pointerId === e.pointerId
      && Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY) <= 5;
  }
  return {
    down(e: Pointer) {
      start = e.isPrimary && e.button === 0 && e.buttons === 1 ? e : null;
    },
    move(e: Pointer) {
      if (!samePoint(e) || e.buttons !== 1) cancel();
    },
    up(e: Pointer): SlotPointerPoint | null {
      const clicked = samePoint(e) && e.isPrimary && e.button === 0 && e.buttons === 0;
      cancel();
      return clicked ? [e.clientX, e.clientY] : null;
    },
    cancel,
  };
}
