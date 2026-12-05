import { invoke, isTauri } from '@tauri-apps/api/core';
import { onScopeDispose, readonly, ref, shallowRef, watch } from 'vue';

export interface StencilPhotoTransferSession {
  id: string;
  url: string;
  qrSvg: string;
  expiresInSeconds: number;
}

type State = 'idle' | 'starting' | 'waiting' | 'receiving' | 'expired' | 'no_lan' | 'bad_photo' | 'needs_restart' | 'failed';
type TerminalState = Extract<State, 'expired' | 'no_lan' | 'bad_photo' | 'needs_restart' | 'failed'>;
type Status = 'waiting' | 'ready' | 'expired';
const POLL_MS = 750;

function transferError(error: unknown): TerminalState {
  const code = error instanceof Error ? error.message : error && typeof error === 'object' && 'code' in error ? error.code : error;
  if (code === 'no_lan' || code === 'expired' || code === 'bad_photo') return code;
  // Dev hot reload can serve this UI to a running, older native binary. Tauri
  // rejects unregistered commands with this exact message, unlike IPC errors.
  if (typeof code === 'string' && /^Command (?:start_stencil_photo_transfer|stencil_photo_transfer_status|take_stencil_photo_transfer|stop_stencil_photo_transfer) not found$/.test(code)) {
    return 'needs_restart';
  }
  return 'failed';
}

function receivedPhoto(value: unknown): File {
  let bytes: Uint8Array;
  if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
  else if (value instanceof Uint8Array) bytes = Uint8Array.from(value);
  else if (Array.isArray(value) && value.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)) bytes = Uint8Array.from(value);
  else throw new Error('bad_photo');
  const starts = (...magic: number[]) => magic.every((byte, index) => byte === bytes[index]);
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  let format: string;
  if (starts(0xff, 0xd8, 0xff)) format = 'jpeg';
  else if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) format = 'png';
  else if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') format = 'webp';
  else if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') format = 'gif';
  else if (ascii(0, 2) === 'BM') format = 'bmp';
  else if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (brand === 'avif' || brand === 'avis') format = 'avif';
    else if (['heic', 'heix', 'hevc', 'hevx'].includes(brand)) format = 'heic';
    else if (brand === 'mif1' || brand === 'msf1') format = 'heif';
    else throw new Error('bad_photo');
  } else throw new Error('bad_photo');
  return new File([bytes], `stencil-photo.${format === 'jpeg' ? 'jpg' : format}`, { type: `image/${format}` });
}

/** Own at most one desktop receiver per dialog. Epochs guard results that
 * arrive after the user cancels, selects locally, switches context, or closes. */
export function useStencilPhotoTransfer(options: {
  enabled: () => boolean;
  locale: () => string;
  onPhoto: (file: File) => void | Promise<void>;
}, dependencies: {
  native?: boolean;
  invoke?: (command: string, args: Record<string, unknown>) => Promise<unknown>;
} = {}) {
  const call = dependencies.invoke ?? invoke;
  const available = dependencies.native ?? isTauri();
  const state = ref<State>('idle');
  const session = shallowRef<StencilPhotoTransferSession | null>(null);
  const secondsRemaining = ref(0);
  let disposed = false;
  let epoch = 0;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let countdownTimer: ReturnType<typeof setTimeout> | undefined;
  let deadline = 0;

  function closeNative(id: string) {
    // Local state is cleared even if native cleanup fails (the native server
    // has its own expiry). It must not disturb the next receiver we create.
    void call('stop_stencil_photo_transfer', { id }).catch(() => {});
  }
  function finish(next: 'idle' | TerminalState, consumed = false) {
    epoch++;
    clearTimeout(pollTimer);
    clearTimeout(countdownTimer);
    pollTimer = undefined;
    countdownTimer = undefined;
    deadline = 0;
    const previous = session.value;
    session.value = null;
    secondsRemaining.value = 0;
    state.value = next;
    if (previous && !consumed) closeNative(previous.id);
  }
  function stop() { finish('idle'); }
  const current = (token: number) => !disposed && token === epoch && options.enabled();

  function tick(token: number) {
    if (!current(token)) return;
    const left = deadline - Date.now();
    if (left <= 0) { finish('expired'); return; }
    secondsRemaining.value = Math.ceil(left / 1000);
    countdownTimer = setTimeout(() => tick(token), left % 1000 || 1000);
  }

  async function poll(token: number, id: string) {
    if (!current(token)) return;
    if (Date.now() >= deadline) { finish('expired'); return; }
    try {
      const status = await call('stencil_photo_transfer_status', { id }) as Status;
      if (!current(token)) return;
      if (status === 'expired' || Date.now() >= deadline) { finish('expired'); return; }
      if (status === 'waiting') {
        pollTimer = setTimeout(() => void poll(token, id), POLL_MS);
        return;
      }
      if (status !== 'ready') { finish('failed'); return; }
      state.value = 'receiving';
      const value = await call('take_stencil_photo_transfer', { id });
      if (!current(token)) return;
      if (Date.now() >= deadline) { finish('expired'); return; }
      const file = receivedPhoto(value);
      // take consumes the one-time native session. Release the UI state
      // before the loader changes enabled or uses the same local-loading path.
      finish('idle', true);
      const delivered = epoch;
      try { await options.onPhoto(file); }
      catch { if (current(delivered)) finish('failed'); }
    } catch (error) { if (current(token)) finish(transferError(error)); }
  }

  async function start() {
    if (!available || disposed || !options.enabled() || state.value === 'starting'
      || state.value === 'waiting' || state.value === 'receiving') return;
    const token = ++epoch;
    state.value = 'starting';
    try {
      const result = await call('start_stencil_photo_transfer', { locale: options.locale() }) as StencilPhotoTransferSession;
      if (!current(token)) { closeNative(result.id); return; }
      if (!Number.isFinite(result.expiresInSeconds) || result.expiresInSeconds <= 0) {
        closeNative(result.id);
        finish('expired');
        return;
      }
      deadline = Date.now() + result.expiresInSeconds * 1000;
      session.value = result;
      state.value = 'waiting';
      tick(token);
      pollTimer = setTimeout(() => void poll(token, result.id), POLL_MS);
    } catch (error) { if (current(token)) finish(transferError(error)); }
  }

  watch(options.enabled, enabled => { if (!enabled) stop(); }, { flush: 'sync' });
  onScopeDispose(() => { disposed = true; stop(); });
  return { available, state: readonly(state), session: readonly(session), secondsRemaining: readonly(secondsRemaining), start, stop };
}
