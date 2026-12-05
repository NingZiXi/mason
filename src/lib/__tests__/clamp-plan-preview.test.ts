import { renderToString } from '@vue/server-renderer';
import { createPinia } from 'pinia';
import { createSSRApp } from 'vue';
import { describe, expect, it } from 'vitest';
import ClampPlanPreview from '../../components/ClampPlanPreview.vue';
import { i18n } from '../../i18n';
import { useConfigStore } from '../../stores/config';
import type { BoardPlacement, StencilPlacementPlans } from '../stencil-placement';

const top: BoardPlacement = { x: 3, y: 23, quarter: 0, stencilFlipped: false };
const bottom: BoardPlacement = { x: -6, y: -22, quarter: 2, stencilFlipped: false };

async function renderPlan(shared: boolean, placements: StencilPlacementPlans) {
  const pinia = createPinia();
  const store = useConfigStore(pinia);
  Object.assign(store.config, {
    appMode: 'jig', pcbSizeX: 50, pcbSizeY: 24,
    pcbOutlinePoints: [[-25, -12], [25, -12], [25, 12], [-25, 12]], pcbOutlineHoles: [],
    stencilSizeX: 120, stencilSizeY: 100,
  });
  store.setSharedStencilSheet(shared);
  store.setStencilPlacements(placements);
  const html = await renderToString(createSSRApp(ClampPlanPreview).use(pinia).use(i18n));
  const paths = [...html.matchAll(/<path\b[^>]*>/g)].flatMap(([tag]) => {
    const classes = tag.match(/\bclass="([^"]*)"/)?.[1].split(/\s+/) ?? [];
    return classes.includes('plan-pcb') ? [{ classes, path: tag.match(/\bd="([^"]*)"/)?.[1] ?? '' }] : [];
  });
  const legend = html.match(/\bclass="plan-legend"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? '';
  return { legend, paths };
}

function outlineCenter(path: string) {
  const points = [...path.matchAll(/[ML]\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/gi)];
  expect(points).toHaveLength(4);
  const mid = (index: number) => {
    const coordinates = points.map(point => Number(point[index]));
    return (Math.min(...coordinates) + Math.max(...coordinates)) / 2;
  };
  return [mid(1), mid(2)];
}

const translated = (key: string) => i18n.global.t(`placement.${key}`);

describe('sidebar clamp plan PCB slots', () => {
  it('shows both confirmed PCB outlines in their places on the same sheet and labels each slot', async () => {
    const { paths, legend } = await renderPlan(true, { top, bottom });
    expect(paths).toHaveLength(2);
    for (const [side, pose] of [['top', top], ['bottom', bottom]] as const) {
      const outline = paths.find(({ classes }) => classes.includes(side));
      expect(outline).toBeDefined();
      expect(outlineCenter(outline!.path)).toEqual([pose.x, pose.y]);
    }
    expect(legend).toContain(translated('frontSlot'));
    expect(legend).toContain(translated('backSlot'));
    expect(legend).not.toContain(translated('facePending'));
  });

  it.each([
    ['top', { top, bottom: null }, top],
    ['bottom', { top: null, bottom }, bottom],
  ] as const)('shows only the known %s slot and marks the other as pending', async (side, placements, pose) => {
    const { paths, legend } = await renderPlan(true, placements);
    expect(paths).toHaveLength(1);
    expect(paths[0].classes).toContain(side);
    expect(outlineCenter(paths[0].path)).toEqual([pose.x, pose.y]);
    expect(legend).toContain(translated('frontSlot'));
    expect(legend).toContain(translated('backSlot'));
    expect(legend).toContain(translated('facePending'));
  });

  it('keeps a single generic PCB and its legend in ordinary single-slot mode', async () => {
    const { paths, legend } = await renderPlan(false, { top: null, bottom: null });
    expect(paths).toHaveLength(1);
    expect(paths[0].classes).not.toContain('top');
    expect(paths[0].classes).not.toContain('bottom');
    expect(outlineCenter(paths[0].path)).toEqual([0, 0]);
    expect(legend).toContain('PCB');
    expect(legend).not.toContain(translated('frontSlot'));
    expect(legend).not.toContain(translated('backSlot'));
  });
});
