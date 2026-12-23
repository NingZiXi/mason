import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { CLICKS_TO_UNLOCK, logoHintLine } from '../logo-hint';
import { useUiStore } from '../../stores/ui';

let disk: Map<string, string>;
const relaunch = () => { setActivePinia(createPinia()); return useUiStore(); };

beforeEach(() => {
  disk = new Map();
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  vi.stubGlobal('localStorage', { getItem: (key: string) => disk.get(key) ?? null, setItem: (key: string, value: string) => disk.set(key, value) });
  vi.stubGlobal('document', { documentElement: { setAttribute() {}, classList: { toggle() {} } } });
});
afterEach(() => vi.unstubAllGlobals());

describe('Logo hint', () => {
  it('waits for the tour, then invites on every launch until the skin is found', () => {
    expect(relaunch().skinHintAvailable).toBe(false);
    useUiStore().dismissOnboarding();
    for (let launch = 0; launch < 20; launch++) expect(relaunch().skinHintAvailable).toBe(true);
  });

  it('never invites again once the skin is found', () => {
    const ui = relaunch();
    ui.dismissOnboarding();
    ui.beginSkinCelebration();
    ui.endSkinCelebration(true);
    expect(ui.skinHintAvailable).toBe(false);
    expect(relaunch().skinHintAvailable).toBe(false);
  });

  it('keeps the goal vague at first and counts down at the end', () => {
    expect([0, 1, 3, 4, 6, 7, 9, 10].map(clicks => logoHintLine(clicks).key.replace('skin.hint', '')))
      .toEqual(['Invite', 'More', 'More', 'Charge', 'Charge', 'Almost', 'Almost', 'Now']);
    expect(logoHintLine(CLICKS_TO_UNLOCK - 1).left).toBe(1);
  });
});
