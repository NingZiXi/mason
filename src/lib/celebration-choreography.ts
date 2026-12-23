/** The skin makeover as pure functions of scene time. Everything is sampled into
 * transform keyframes, so the compositor can play it while the UI is busy. */
export type Point = { x: number; y: number };
export type Rect = { left: number; top: number; width: number; height: number };
export type Axis = 'x' | 'y';
export type Front = { position: number; tilt: number };
/** One coat: a straight front crossing a panel. `width` runs along the front. */
export type Wipe = { axis: Axis; rect: Rect; start: number; end: number; front: (time: number) => Front };
type Leg = { start: number; end: number; flight: number; at: (progress: number, time: number) => Point };
export type Track = { launch: number; at: (time: number) => Point };

export const SCENE_MS = 5250;
export const SAMPLE_MS = 1000 / 40;
/** Room behind a tilted front, so its box never exposes a corner. */
export const WIPE_MARGIN = 120;
export const HEADER = { start: 650, end: 1700 } as const;
export const SIDEBAR = { start: 1000, end: 2700 } as const;
export const STAGE = { start: 1750, end: 3550 } as const;
export const STAMPS = [3560, 3760] as const;
export const GATHER = 4300;
export const JUMP = { start: 4330, stagger: 70, duration: 520 } as const;

export const clamp01 = (value: number) => Math.max(0, Math.min(1, value));
const inOut = (u: number) => u * u * (3 - 2 * u);
export const overshoot = (u: number) => 1 + 2.7 * (u - 1) ** 3 + 1.7 * (u - 1) ** 2;
const progress = (time: number, start: number, end: number) => clamp01((time - start) / (end - start));

/** Header brush: one confident stroke. */
export function brushWipe(rect: Rect): Wipe {
  const reach = 26;
  return { axis: 'x', rect, ...HEADER, front: time => {
    const u = progress(time, HEADER.start, HEADER.end);
    return { position: -reach + (rect.width + reach * 2) * inOut(u), tilt: 0 };
  } };
}

/** Sidebar roller: three pushes that slow down but never stop or roll back. */
export function rollerWipe(rect: Rect): Wipe {
  const reach = 30, pushes = 3;
  return { axis: 'y', rect, ...SIDEBAR, front: time => {
    const u = progress(time, SIDEBAR.start, SIDEBAR.end), phase = Math.PI * 2 * pushes;
    return { position: -reach + (rect.height + reach * 2) * (u - .8 * Math.sin(phase * u) / phase), tilt: 0 };
  } };
}

/** Preview squeegee: two workers pull it, first one ahead and then the other. */
export function squeegeeWipe(rect: Rect): Wipe {
  const most = Math.min(3.2, Math.atan(56 / Math.max(1, rect.width / 2)) * 180 / Math.PI);
  const reach = 40 + Math.tan(most * Math.PI / 180) * rect.width / 2;
  return { axis: 'y', rect, ...STAGE, front: time => {
    const u = progress(time, STAGE.start, STAGE.end);
    return {
      position: -reach + (rect.height + reach * 2) * (.35 * u + .65 * inOut(u)),
      tilt: most * Math.sin(Math.PI * 3 * u) * Math.sin(Math.PI * u),
    };
  } };
}

const px = (value: number) => `${Math.round(value * 100) / 100}px`;
const deg = (value: number) => `${Math.round(value * 1000) / 1000}deg`;

/** The moving window and the content inside it use exactly inverse transforms:
 * the front travels while the pixels it uncovers stay where they belong. */
export function wipeTransforms(axis: Axis, { position, tilt }: Front) {
  const move = axis === 'x' ? 'translateX' : 'translateY';
  return {
    window: `${move}(${px(position)}) rotate(${deg(tilt)})`,
    content: `rotate(${deg(-tilt)}) ${move}(${px(-position)})`,
  };
}

/** Static boxes for `wipeTransforms`. The window ends on the front at rest;
 * `content` is the captured element, which may extend outside the panel. */
export function wipeBoxes(wipe: Pick<Wipe, 'axis' | 'rect'>, content: Rect) {
  const { axis, rect } = wipe, m = WIPE_MARGIN;
  const x = rect.left - content.left, y = rect.top - content.top;
  const window = axis === 'y'
    ? { left: x - m, top: y - rect.height - m * 2, width: rect.width + m * 2, height: rect.height + m * 2 }
    : { left: x - rect.width - m * 2, top: y - m, width: rect.width + m * 2, height: rect.height + m * 2 };
  const pivot = axis === 'y' ? { x: x + rect.width / 2, y } : { x, y: y + rect.height / 2 };
  const box = (r: Rect) => `left: ${px(r.left)}; top: ${px(r.top)}; width: ${px(r.width)}; height: ${px(r.height)};`;
  return {
    window: `${box(window)} transform-origin: ${px(pivot.x - window.left)} ${px(pivot.y - window.top)};`,
    content: `${box({ left: -window.left, top: -window.top, width: content.width, height: content.height })} transform-origin: ${px(pivot.x)} ${px(pivot.y)};`,
  };
}

/** A point fixed to the tool: `along` its length from the centre, `ahead` of the front. */
export function onFront(wipe: Wipe, time: number, along: number, ahead = 0): Point {
  const { position, tilt } = wipe.front(time), { rect } = wipe;
  const angle = tilt * Math.PI / 180, cos = Math.cos(angle), sin = Math.sin(angle);
  const [x, y] = wipe.axis === 'y' ? [along, ahead] : [ahead, along];
  const pivot = wipe.axis === 'y'
    ? { x: rect.left + rect.width / 2, y: rect.top + position } : { x: rect.left + position, y: rect.top + rect.height / 2 };
  return { x: pivot.x + x * cos - y * sin, y: pivot.y + x * sin + y * cos };
}

/** Join work legs with bowed flights and a small idle bob while waiting. */
export function crewTrack(origin: Point, legs: readonly Leg[]): Track {
  const launch = legs.length ? legs[0].start - legs[0].flight : 0;
  return { launch, at: time => {
    let from = origin, freeAt = launch;
    for (const leg of legs) {
      if (time < leg.start) {
        const takeOff = Math.max(freeAt, leg.start - leg.flight);
        if (time <= takeOff) {
          const wait = takeOff > freeAt ? clamp01((time - freeAt) / (takeOff - freeAt)) : 0;
          return { x: from.x, y: from.y - 7 * Math.abs(Math.sin(wait * Math.PI * Math.max(1, Math.round((takeOff - freeAt) / 420)))) };
        }
        const to = leg.at(0, leg.start), u = inOut((time - takeOff) / (leg.start - takeOff));
        const dx = to.x - from.x, dy = to.y - from.y;
        const bow = Math.min(90, Math.hypot(dx, dy) * .2) * 4 * u * (1 - u);
        return { x: from.x + dx * u, y: from.y + dy * u - bow };
      }
      if (time <= leg.end) return leg.at(progress(time, leg.start, leg.end), time);
      from = leg.at(1, leg.end);
      freeAt = leg.end;
    }
    return from;
  } };
}

export function jumpHeight(time: number, index: number): number {
  const u = progress(time, JUMP.start + index * JUMP.stagger, JUMP.start + index * JUMP.stagger + JUMP.duration);
  return 58 * 4 * u * (1 - u);
}

/** Evenly spaced keyframes, always including both ends. */
export function sample(start: number, end: number, frame: (time: number) => Keyframe, step = SAMPLE_MS): Keyframe[] {
  const steps = Math.max(1, Math.ceil((end - start) / step));
  return Array.from({ length: steps + 1 }, (_, i) => frame(start + (end - start) * i / steps));
}
