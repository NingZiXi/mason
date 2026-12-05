import { createSSRApp } from 'vue';
import { renderToString } from '@vue/server-renderer';
import { describe, expect, it } from 'vitest';
import Panel from '../../components/StencilPhotoTransferPanel.vue';
import { i18n } from '../../i18n';

async function panel(props: InstanceType<typeof Panel>['$props']) {
  const app = createSSRApp(Panel, { ...props });
  app.use(i18n);
  return renderToString(app);
}

describe('phone photo upload panel', () => {
  const session = { url: 'http://192.168.1.23:21920/photo/demo', qrSvg: '<svg xmlns="http://www.w3.org/2000/svg"/>' };
  it('shows the waiting QR code, a selectable link, and the remaining time', async () => {
    const html = await panel({ phase: 'waiting', secondsRemaining: 124, session });
    expect(html).toContain('data:image/svg+xml');
    expect(html).toContain(session.url);
    expect(html).toContain('02:04');
    expect(html).toContain(i18n.global.t('placement.phone.waiting'));
  });
  it('points to the newer desktop process when commands are missing and omits the retry that cannot work', async () => {
    const html = await panel({ phase: 'error', error: 'needs_restart', secondsRemaining: 0, session: null });
    expect(html).toContain(i18n.global.t('placement.phone.needsRestart'));
    expect(html).not.toContain(i18n.global.t('placement.phone.retry'));
    expect(html).not.toContain(i18n.global.t('placement.phone.guide'));
    expect(html).toContain(i18n.global.t('placement.phone.back'));
  });
  it('never shows a stale link after expiry, and offers recovery for no Wi-Fi address', async () => {
    const expired = await panel({ phase: 'expired', secondsRemaining: 0, session });
    expect(expired).not.toContain(session.url);
    expect(expired).toContain(i18n.global.t('placement.phone.retry'));
    const noLan = await panel({ phase: 'error', error: 'no_lan', secondsRemaining: 0, session: null });
    expect(noLan).toContain(i18n.global.t('placement.phone.noLan'));
    expect(noLan).toContain(i18n.global.t('placement.phone.back'));
  });
});
