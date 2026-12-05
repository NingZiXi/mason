import { createPinia } from 'pinia';
import { createSSRApp, defineComponent } from 'vue';
import { renderToString } from '@vue/server-renderer';
import { describe, expect, it, vi } from 'vitest';
import StencilPlacementForm from '../../components/StencilPlacementForm.vue';
import { i18n } from '../../i18n';
import { useConfigStore } from '../../stores/config';
import { useStencilPhotoStore } from '../../stores/stencil-photo';

vi.mock('../../components/MotionCollapse.vue', () => ({
  default: defineComponent({ inheritAttrs: false, props: ['open'], setup: (props, { slots }) => () => props.open ? slots.default?.() : null }),
}));

describe('stencil reference in the sidebar', () => {
  it('shows the shared-sheet switch before the position editor or a photo is opened', async () => {
    const pinia = createPinia();
    const config = useConfigStore(pinia);
    expect(config.config.stencilPlacementEnabled).toBe(false);
    expect(useStencilPhotoStore(pinia).reference).toBeNull();
    const app = createSSRApp(StencilPlacementForm);
    app.use(pinia).use(i18n);
    app.component('ElInputNumber', defineComponent({ setup: () => () => null }));
    const html = await renderToString(app);
    const sharedSwitch = html.match(/<button[^>]*class="shared-entry"[^>]*>/)?.[0];
    expect(sharedSwitch).toContain('aria-checked="false"');
    expect(sharedSwitch).not.toMatch(/\sdisabled\b/);
    expect(html).not.toContain(i18n.global.t('placement.fromPhoto'));
  });
  it('keeps photo editing in one entry and explains when the saved match needs checking', async () => {
    const render = async (width: number, withPhoto: boolean) => {
      const pinia = createPinia();
      const config = useConfigStore(pinia);
      config.setSharedStencilSheet(true);
      config.setStencilPlacement('top', { x: 0, y: 22, quarter: 0 });
      config.config.stencilPlacementEnabled = true;
      if (withPhoto) useStencilPhotoStore(pinia).saveReference({
        blob: new Blob([], { type: 'image/jpeg' }), width: 200, height: 180,
        quad: [[12, 10], [188, 10], [188, 170], [12, 170]], quarter: 0,
        sides: ['top'], sheetX: 100, sheetY: 100,
      });
      config.config.stencilSizeX = width;
      const app = createSSRApp(StencilPlacementForm);
      app.use(pinia).use(i18n);
      app.component('ElInputNumber', defineComponent({ setup: () => () => null }));
      return renderToString(app);
    };
    const initial = await render(100, false);
    expect(initial).toContain(i18n.global.t('placement.fromPhoto'));
    expect(initial).not.toContain('face-flip');
    expect(initial).not.toContain(i18n.global.t('placement.photoFaceDown'));
    const saved = await render(100, true);
    expect(saved).toContain(i18n.global.t('placement.photoPreview'));
    expect(saved).toContain(i18n.global.t('placement.editPhotoPlacement'));
    expect(saved).not.toContain(i18n.global.t('placement.fromPhoto'));
    const otherSize = await render(110, true);
    expect(otherSize).toContain(i18n.global.t('placement.photoPreview'));
    expect(otherSize).toContain(i18n.global.t('placement.photoSizeChanged'));
  });
});
