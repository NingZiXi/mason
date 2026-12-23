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

export function previewPixelRatio(info: PreviewNavigatorInfo = globalThis.navigator): number {
  const dpr = Number.isFinite(info.devicePixelRatio) && (info.devicePixelRatio ?? 0) > 0
    ? info.devicePixelRatio! : 1;
  const cores = info.hardwareConcurrency ?? 0;
  const memory = info.deviceMemory ?? 0;
  const lowPowerMac = /Mac/i.test(info.platform ?? '') && (cores > 0 && cores <= 8 || memory > 0 && memory <= 8);
  const lowPowerWebView = cores > 0 && cores <= 4 || memory > 0 && memory <= 4;
  const cap = lowPowerMac || lowPowerWebView ? 1.25 : 1.5;
  return Math.min(dpr, cap);
}
