import { invoke } from '@tauri-apps/api/core';

const IMAGE_TYPES: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  bmp: 'image/bmp', gif: 'image/gif', avif: 'image/avif', heic: 'image/heic', heif: 'image/heif',
};
function imageMime(path: string): string | undefined {
  const extension = path.match(/\.([a-z\d]+)$/i)?.[1].toLowerCase();
  return extension && Object.prototype.hasOwnProperty.call(IMAGE_TYPES, extension) ? IMAGE_TYPES[extension] : undefined;
}

export function photoDropPath(paths: readonly string[]): string | undefined {
  return paths.find(path => !!imageMime(path));
}

export function droppedPhoto(files: FileList | null | undefined): File | undefined {
  return Array.from(files ?? []).find(file => file.type.startsWith('image/') || imageMime(file.name));
}

/** Native positions use device pixels; hit-test the actual visible dialog in CSS pixels. */
export function nativeDropHits(target: HTMLElement | null, point: { x: number; y: number },
  scale: number, fromPoint: (x: number, y: number) => Element | null): boolean {
  return !!target && Number.isFinite(scale) && scale > 0 && Number.isFinite(point.x) && Number.isFinite(point.y)
    && target.contains(fromPoint(point.x / scale, point.y / scale));
}

export async function readDroppedImage(path: string): Promise<File> {
  const type = imageMime(path);
  if (!type) throw new Error('Unsupported photo extension');
  const name = path.split(/[/\\]/).pop() || path;
  const bytes = await invoke<ArrayBuffer | number[]>('read_dropped_file', { path });
  return new File([Array.isArray(bytes) ? Uint8Array.from(bytes) : bytes], name, { type });
}
