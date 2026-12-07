import type { AppConfig } from '../stores/config';
import type { JigPrintSide } from './component-relief';

export const JIG_FIXTURE_KEYS = [
  'stencilSizeX', 'stencilSizeY', 'stencilLip', 'stencilPlacementEnabled',
  'componentReliefEnabled', 'componentReliefDepth', 'baseHeight', 'topCoverHeight', 'insertHeight',
  'platterHeight', 'platterMargin', 'platterCornerRadius', 'windowGap', 'pcbPocketClearance',
  'jigSize', 'screwSpacing', 'screwSpec', 'cornerScrewD', 'postClearance', 'periScrewD',
  'outerCornerRadius', 'useHexNut', 'nutAcrossFlats', 'nutHeight', 'nutPocketClearance',
  'ejectSlotWidth', 'ejectHoleDiameter', 'pryNotchSides', 'pryNotchScale',
] as const satisfies readonly (keyof AppConfig)[];

export type JigFixtureSettings = Pick<AppConfig, typeof JIG_FIXTURE_KEYS[number]>;
export type JigFixturePair = Record<JigPrintSide, JigFixtureSettings>;

export function pickJigFixture(c: AppConfig): JigFixtureSettings {
  return { ...Object.fromEntries(JIG_FIXTURE_KEYS.map(key => [key, c[key]])),
    pryNotchSides: [...c.pryNotchSides] } as JigFixtureSettings;
}

/** The open editor owns the live values; the other fixture keeps its own snapshot. */
export function jigConfigForSide(c: AppConfig, side: JigPrintSide): AppConfig {
  if (isSeparateJig(c) && side !== c.jigPrintSide && c.jigFixtures) {
    const settings = c.jigFixtures[side];
    return { ...c, ...settings, jigPrintSide: side };
  }
  return c.jigPrintSide === side ? c : { ...c, jigPrintSide: side };
}

export function jigFixturePair(c: AppConfig): JigFixturePair {
  return { top: pickJigFixture(jigConfigForSide(c, 'top')), bottom: pickJigFixture(jigConfigForSide(c, 'bottom')) };
}

/** A side switch only changes the view, not the output of a two-set job. */
export function canonicalJigJob(c: AppConfig): AppConfig {
  if (!isSeparateJig(c)) return c;
  const fixtures = jigFixturePair(c);
  return { ...c, ...fixtures.top, jigPrintSide: 'top', jigFixtures: fixtures };
}

export type JigTrayMode = 'single' | 'separate' | 'reversible';

export function preferredJigSide(hasTop: boolean, hasBottom: boolean): JigPrintSide {
  return !hasTop && hasBottom ? 'bottom' : 'top';
}

type JigLayout = Pick<AppConfig, 'appMode' | 'jigTrayMode' | 'stencilSharedSheet' | 'stencilPlacementEnabled'>;

export function isSeparateJig(c: JigLayout): boolean {
  return exportsBothJigSides(c) && c.jigTrayMode === 'separate';
}

export function isReversibleJig(c: JigLayout): boolean {
  return exportsBothJigSides(c) && c.jigTrayMode === 'reversible';
}

export function exportsBothJigSides(c: JigLayout): boolean {
  return c.appMode === 'jig' && !(c.stencilPlacementEnabled && c.stencilSharedSheet)
    && (c.jigTrayMode === 'separate' || c.jigTrayMode === 'reversible');
}
