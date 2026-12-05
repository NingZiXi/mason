import { describe, expect, it } from 'vitest';
import { trackSlotPress } from '../preview-slot-pointer';

const pointer = (patch: Partial<PointerEvent> = {}) => ({
  clientX: 125, clientY: 218, pointerId: 1, button: 0, buttons: 1, isPrimary: true, ...patch,
});

describe('picking a slot on the assembly canvas', () => {
  it('accepts only a short primary click at its released position', () => {
    const press = trackSlotPress();
    press.down(pointer());
    press.move(pointer({ clientX: 127, clientY: 220 }));
    expect(press.up(pointer({ clientX: 127, clientY: 220, buttons: 0 }))).toEqual([127, 220]);
    for (const down of [pointer({ button: 2, buttons: 2 }), pointer({ isPrimary: false })]) {
      press.down(down);
      expect(press.up(pointer({ buttons: 0 }))).toBeNull();
    }
  });

  it('never treats a drag that returns to its origin or a cancelled pointer as a click', () => {
    const press = trackSlotPress();
    press.down(pointer());
    press.move(pointer({ clientX: 150 }));
    press.move(pointer());
    expect(press.up(pointer({ buttons: 0 }))).toBeNull();
    press.down(pointer());
    press.cancel();
    expect(press.up(pointer({ buttons: 0 }))).toBeNull();
    press.down(pointer());
    expect(press.up(pointer({ pointerId: 2, buttons: 0 }))).toBeNull();
  });
});
