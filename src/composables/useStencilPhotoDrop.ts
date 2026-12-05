import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWebview, type DragDropEvent } from '@tauri-apps/api/webview';
import { onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue';
import { droppedPhoto, nativeDropHits, photoDropPath, readDroppedImage } from '../lib/photo-file-drop';

/** The dialog owns its drops. WebView2 intercepts native file drags, so the
 * HTML handlers are the fallback for web and platforms with DOM delivery. */
export function useStencilPhotoDrop(options: {
  target: Ref<HTMLElement | null>;
  enabled: () => boolean;
  load: (file: File) => Promise<void>;
  onAccept?: () => void;
  onError: () => void;
}) {
  const dragOver = ref(false);
  let domDepth = 0;
  let nativeImage = false;
  let dropping = false;
  let alive = true;
  let revision = 0;
  let unlisten: (() => void) | undefined;
  function clearDrag() {
    dragOver.value = false;
    domDepth = 0;
    nativeImage = false;
  }
  watch(options.enabled, enabled => {
    if (enabled) return;
    revision++;
    clearDrag();
  }, { flush: 'sync' });

  async function accept(read: () => File | Promise<File>) {
    if (!alive || dropping || !options.enabled()) return;
    const token = revision;
    dropping = true;
    try {
      // A local choice wins immediately, even if the native file read takes time.
      options.onAccept?.();
      const file = await read();
      if (alive && token === revision && options.enabled()) await options.load(file);
    } catch {
      if (alive && token === revision && options.enabled()) options.onError();
    } finally { dropping = false; }
  }
  function onDragEnter(event: DragEvent) {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    if (!options.enabled() || dropping) return;
    domDepth += 1;
    dragOver.value = true;
  }
  function onDragOver(event: DragEvent) {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = options.enabled() && !dropping ? 'copy' : 'none';
  }
  function onDragLeave(_event: DragEvent) {
    domDepth = Math.max(0, domDepth - 1);
    if (!domDepth) dragOver.value = false;
  }
  function onDrop(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    clearDrag();
    if (!options.enabled() || dropping) return;
    const file = droppedPhoto(event.dataTransfer?.files);
    if (file) void accept(() => file);
    else options.onError();
  }

  function nativeDrag(event: DragDropEvent) {
    if (event.type === 'leave') { clearDrag(); return; }
    const target = options.target.value;
    const hits = nativeDropHits(target, event.position, window.devicePixelRatio || 1,
      (x, y) => document.elementFromPoint(x, y));
    if (event.type === 'enter') nativeImage = !!photoDropPath(event.paths);
    if (event.type !== 'drop') {
      dragOver.value = !!(options.enabled() && !dropping && nativeImage && hits);
      return;
    }
    clearDrag();
    if (!hits || !options.enabled() || dropping) return;
    const path = photoDropPath(event.paths);
    if (path) void accept(() => readDroppedImage(path));
    else options.onError();
  }
  onMounted(async () => {
    if (!isTauri()) return;
    try {
      const stop = await getCurrentWebview().onDragDropEvent(({ payload }) => { if (alive) nativeDrag(payload); });
      if (alive) unlisten = stop;
      else stop();
    } catch (error) { if (alive) console.warn('Native stencil photo drop is not available:', error); }
  });
  onBeforeUnmount(() => { alive = false; clearDrag(); unlisten?.(); });
  return { dragOver, onDragEnter, onDragOver, onDragLeave, onDrop };
}
