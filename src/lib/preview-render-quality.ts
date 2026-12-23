/** Resolve a conservative drawing-buffer scale for the 3D viewport.
 *
 * WebViews on slower Macs often expose a Retina devicePixelRatio of 2 while
 * their integrated GPU cannot keep up with a 2x buffer. Keeping the CSS size
 * unchanged and reducing only the drawing buffer cuts fragment work without
 * changing any model coordinates or interaction behavior.
 */
export interface PreviewNavigatorInfo {
  devicePixelRatio?: number;
  hardwareConcurrency?: number;
  deviceMemory?: number;
  platform?: string;
}

/** devicePixelRatio belongs to window; the capability hints belong to navigator. */
function currentDisplay(): PreviewNavigatorInfo {
  const { hardwareConcurrency, deviceMemory, platform } = globalThis.navigator as PreviewNavigatorInfo;
  return { devicePixelRatio: globalThis.devicePixelRatio, hardwareConcurrency, deviceMemory, platform };
}

function isLowPower({ hardwareConcurrency: cores = 0, deviceMemory: memory = 0, platform = '' }: PreviewNavigatorInfo): boolean {
  const limit = /Mac/i.test(platform) ? 8 : 4;
  return cores > 0 && cores <= limit || memory > 0 && memory <= limit;
}

/** Multisampling matters most at 1x, where every model edge is a visible stair. */
export function previewAntialias(info: PreviewNavigatorInfo = currentDisplay()): boolean {
  return !isLowPower(info);
}

export function previewPixelRatio(info: PreviewNavigatorInfo = currentDisplay()): number {
  const dpr = Number.isFinite(info.devicePixelRatio) && (info.devicePixelRatio ?? 0) > 0
    ? info.devicePixelRatio! : 1;
  return Math.min(dpr, isLowPower(info) ? 1.25 : 1.5);
}
