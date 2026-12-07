import type { JigPrintSide } from './component-relief';

interface ReviewSource {
  config: { appMode: 'jig' | 'stencil'; stencilSizeX: number; stencilSizeY: number };
  stencilSizeReviewed: boolean;
  stencilSizeReviewRevision: number;
  confirmStencilSizeReview: (revision: number, side?: JigPrintSide) => boolean;
  isStencilSizeReviewedFor?: (side: JigPrintSide) => boolean;
  configForJigSide?: (side: JigPrintSide) => { stencilSizeX: number; stencilSizeY: number };
}

/** Gate all output paths before choosing a directory or writing any files.
 * A dialog can only acknowledge the exact board/dimensions it displayed.
 */
export async function reviewStencilSizeForExport(source: ReviewSource,
  prompt: (size: { x: number; y: number }) => Promise<boolean>, active: () => boolean = () => true,
  side?: JigPrintSide,
): Promise<'ready' | 'cancelled' | 'changed' | 'disposed'> {
  if (!active()) return 'disposed';
  if (source.config.appMode !== 'jig' || (side ? source.isStencilSizeReviewedFor?.(side) : source.stencilSizeReviewed)) return 'ready';
  const revision = source.stencilSizeReviewRevision;
  const sheet = side && source.configForJigSide ? source.configForJigSide(side) : source.config;
  if (!await prompt({ x: sheet.stencilSizeX, y: sheet.stencilSizeY })) return 'cancelled';
  if (!active()) return 'disposed';
  if (source.config.appMode !== 'jig' || !source.confirmStencilSizeReview(revision, side)) return 'changed';
  return 'ready';
}
