import { describe, expect, it } from 'vitest';
import {
  brushWipe, crewTrack, GATHER, jumpHeight, onFront, rollerWipe, sample, SCENE_MS, squeegeeWipe,
  STAMPS, wipeBoxes, WIPE_MARGIN, wipeTransforms, type Wipe,
} from '../celebration-choreography';

const rect = { left: 300, top: 56, width: 900, height: 700 };
const wipes: Array<[string, Wipe]> = [['brush', brushWipe(rect)], ['roller', rollerWipe(rect)], ['squeegee', squeegeeWipe(rect)]];
const times = (wipe: Wipe) => Array.from({ length: 101 }, (_, i) => wipe.start + (wipe.end - wipe.start) * i / 100);

/** Apply a transform list to a point around the origin, last function first. */
function apply(transform: string, [x, y]: [number, number]): [number, number] {
  return [...transform.matchAll(/(\w+)\((-?[\d.]+)/g)].reverse().reduce<[number, number]>(([px, py], [, name, raw]) => {
    const value = Number(raw), angle = value * Math.PI / 180;
    if (name === 'translateX') return [px + value, py];
    if (name === 'translateY') return [px, py + value];
    return [px * Math.cos(angle) - py * Math.sin(angle), px * Math.sin(angle) + py * Math.cos(angle)];
  }, [x, y]);
}

describe('celebration wipes', () => {
  it.each(wipes)('%s keeps uncovered pixels in place while the front moves', (_, wipe) => {
    for (const time of times(wipe)) {
      const { window, content } = wipeTransforms(wipe.axis, wipe.front(time));
      const [x, y] = apply(`${window} ${content}`, [431, -217]);
      expect(x).toBeCloseTo(431, 1);
      expect(y).toBeCloseTo(-217, 1);
    }
  });

  it.each(wipes)('%s starts fully covered, ends fully revealed and never runs back', (_, wipe) => {
    const half = (wipe.axis === 'y' ? rect.width : rect.height) / 2;
    const length = wipe.axis === 'y' ? rect.height : rect.width;
    const slope = (tilt: number) => half * Math.tan(Math.abs(tilt) * Math.PI / 180);
    const first = wipe.front(wipe.start), last = wipe.front(wipe.end);
    expect(first.position + slope(first.tilt)).toBeLessThan(0);
    expect(last.position - slope(last.tilt)).toBeGreaterThan(length);
    const positions = times(wipe).map(time => wipe.front(time).position);
    positions.slice(1).forEach((position, i) => expect(position).toBeGreaterThanOrEqual(positions[i]));
    // The clipping window must still cover the far corners when fully tilted.
    for (const time of times(wipe)) expect(wipe.front(time).position + slope(wipe.front(time).tilt)).toBeLessThan(length + WIPE_MARGIN * 2);
  });

  it('lines the window up with a panel inside a larger captured element', () => {
    const { window, content } = wipeBoxes(squeegeeWipe(rect), { left: 0, top: 56, width: 1200, height: 700 });
    expect(window).toBe('left: 180px; top: -940px; width: 1140px; height: 940px; transform-origin: 570px 940px;');
    expect(content).toBe('left: -180px; top: 940px; width: 1200px; height: 700px; transform-origin: 750px 0px;');
  });

  it('keeps both squeegee workers on the blade', () => {
    const wipe = squeegeeWipe(rect);
    for (const time of times(wipe)) {
      const left = onFront(wipe, time, -380), right = onFront(wipe, time, 380);
      expect(Math.hypot(right.x - left.x, right.y - left.y)).toBeCloseTo(760, 6);
    }
  });
});

describe('celebration crew', () => {
  const leg = (start: number, end: number, x: number) => ({ start, end, flight: 300, at: (u: number) => ({ x: x + u * 50, y: 200 }) });
  const track = crewTrack({ x: 30, y: 30 }, [leg(600, 1200, 400), leg(2400, 2600, 900)]);

  it('leaves the Logo, reaches each job on time and rests at the end', () => {
    expect(track.launch).toBe(300);
    expect(track.at(0)).toEqual({ x: 30, y: 30 });
    expect(track.at(600)).toEqual({ x: 400, y: 200 });
    expect(track.at(2400)).toEqual({ x: 900, y: 200 });
    expect(track.at(9000)).toEqual({ x: 950, y: 200 });
  });

  it('never teleports between flights, work and waiting', () => {
    for (let time = 300; time < 2700; time += 5) {
      const a = track.at(time), b = track.at(time + 5);
      expect(Math.hypot(b.x - a.x, b.y - a.y)).toBeLessThan(20);
    }
  });

  it('finishes every beat before the result card opens', () => {
    expect(Math.max(...STAMPS)).toBeLessThan(GATHER);
    for (let actor = 0; actor < 6; actor++) expect(jumpHeight(SCENE_MS, actor)).toBe(0);
  });

  it('samples both ends exactly', () => {
    const frames = sample(100, 230, time => ({ opacity: time }), 50);
    expect(frames.map(frame => frame.opacity)).toEqual([100, 100 + 130 / 3, 100 + 260 / 3, 230].map(v => expect.closeTo(v as number, 6)));
  });
});
