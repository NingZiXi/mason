import { afterEach, describe, expect, it, vi } from 'vitest';
import { rippleSkin } from '../skin-ripple';

function setup(supported = true) {
  const classes = new Set<string>(), animate = vi.fn();
  const transitions: Array<{ finish: () => void; skipTransition: ReturnType<typeof vi.fn> }> = [];
  vi.stubGlobal('innerWidth', 800); vi.stubGlobal('innerHeight', 600);
  vi.stubGlobal('document', {
    documentElement: { animate, classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c) } },
    ...(supported ? { startViewTransition: (apply: () => void) => {
      apply();
      let finish = () => {};
      const finished = new Promise<void>(resolve => { finish = resolve; });
      const transition = { ready: Promise.resolve(), finished, finish, skipTransition: vi.fn(() => finish()) };
      transitions.push(transition);
      return transition;
    } } : {}),
  });
  return { classes, animate, transitions };
}
afterEach(() => vi.unstubAllGlobals());

describe('settings skin ripple', () => {
  it('still applies the skin without View Transitions', async () => {
    const { animate } = setup(false), apply = vi.fn();
    await rippleSkin({ x: 1, y: 1 }, apply);
    expect(apply).toHaveBeenCalledOnce();
    expect(animate).not.toHaveBeenCalled();
  });

  it('reaches the farthest corner and cleans up', async () => {
    const { classes, animate, transitions } = setup();
    const done = rippleSkin({ x: 200, y: 200 }, () => {});
    await Promise.resolve(); await Promise.resolve();
    expect(classes.has('skin-rippling')).toBe(true);
    expect(animate.mock.calls[0][0].clipPath[1]).toBe(`circle(${Math.hypot(600, 400)}px at 200px 200px)`);
    transitions[0].finish();
    await done;
    expect(classes.size).toBe(0);
  });

  it('lets a newer choice replace a running ripple', async () => {
    const { classes, transitions } = setup();
    const first = rippleSkin({ x: 0, y: 0 }, () => {}), second = rippleSkin({ x: 0, y: 0 }, () => {});
    expect(transitions[0].skipTransition).toHaveBeenCalledOnce();
    await first;
    expect(classes.has('skin-rippling')).toBe(true);
    transitions[1].finish();
    await second;
    expect(classes.size).toBe(0);
  });
});
