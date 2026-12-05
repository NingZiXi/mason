import { alignStencilPhoto, StencilPhotoError, type StencilPhotoInput, type StencilPhotoResult } from './index';
import { detectStencilQuad, type Quad } from './quad';

export type CalibrationError = 'stencilNotFound' | 'noPads' | 'noMatch' | 'analysis';
export interface CalibrationReply { quad: Quad | null; result: StencilPhotoResult | null; error: CalibrationError | null }

self.onmessage = (event: MessageEvent<StencilPhotoInput>) => {
  const input = event.data;
  let quad: Quad | null = input.quad ?? null;
  let reply: CalibrationReply;
  try {
    quad ??= detectStencilQuad(input.image, input.stencilSizeX / input.stencilSizeY);
    if (!quad) throw new StencilPhotoError('stencilNotFound');
    const result = alignStencilPhoto({ ...input, quad });
    reply = { quad, result, error: null };
  } catch (error) {
    reply = { quad, result: null, error: error instanceof StencilPhotoError ? error.code : 'analysis' };
  }
  self.postMessage(reply);
};
