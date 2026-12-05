import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, ref } from 'vue';
import { useStencilPhotoTransfer, type StencilPhotoTransferSession } from '../useStencilPhotoTransfer';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function transfer(id = 'one', seconds = 30): StencilPhotoTransferSession {
  return { id, url: `http://192.168.1.2:3000/${id}`, qrSvg: '<svg></svg>', expiresInSeconds: seconds };
}
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const scopes: ReturnType<typeof effectScope>[] = [];
const flush = () => vi.advanceTimersByTimeAsync(0);
let priorFile: typeof File;
beforeEach(() => {
  vi.useFakeTimers();
  priorFile = globalThis.File;
  if (typeof globalThis.File !== 'function') {
    vi.stubGlobal('File', class TestFile extends Blob {
      constructor(parts: BlobPart[], readonly name: string, options: FilePropertyBag) { super(parts, options); }
    });
  }
});
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop();
  if (globalThis.File !== priorFile) vi.unstubAllGlobals();
  vi.useRealTimers();
});

function setup(native = true, onPhoto = vi.fn<(file: File) => void>()) {
  const enabled = ref(true);
  const start = vi.fn<(args: { locale: string }) => Promise<StencilPhotoTransferSession>>().mockResolvedValue(transfer());
  const status = vi.fn<(args: { id: string }) => Promise<'waiting' | 'ready' | 'expired'>>().mockResolvedValue('waiting');
  const take = vi.fn<(args: { id: string }) => Promise<unknown>>().mockResolvedValue(jpeg.buffer);
  const stop = vi.fn<(args: { id: string }) => Promise<void>>().mockResolvedValue(undefined);
  const invoke = vi.fn((command: string, args: Record<string, unknown>) => {
    switch (command) {
      case 'start_stencil_photo_transfer': return start(args as { locale: string });
      case 'stencil_photo_transfer_status': return status(args as { id: string });
      case 'take_stencil_photo_transfer': return take(args as { id: string });
      case 'stop_stencil_photo_transfer': return stop(args as { id: string });
      default: throw new Error(`Unexpected command: ${command}`);
    }
  });
  const scope = effectScope(); scopes.push(scope);
  const receiver = scope.run(() => useStencilPhotoTransfer({ enabled: () => enabled.value, locale: () => 'zh', onPhoto }, { native, invoke }))!;
  return { receiver, enabled, scope, onPhoto, invoke, start, status, take, stop };
}

describe('one-time stencil photo transfer', () => {
  it('never calls native commands in the web preview or while unavailable', async () => {
    const demo = setup(false);
    await demo.receiver.start();
    expect(demo.receiver.available).toBe(false);
    expect(demo.invoke).not.toHaveBeenCalled();
    const blocked = setup();
    blocked.enabled.value = false;
    await blocked.receiver.start();
    expect(blocked.invoke).not.toHaveBeenCalled();
  });

  it('starts one session, polls without overlap and closes before passing one native image to the loader', async () => {
    const s = setup();
    s.onPhoto.mockImplementation(() => {
      expect(s.receiver.state.value).toBe('idle');
      expect(s.receiver.session.value).toBeNull();
      s.enabled.value = false; // The actual photo loader makes the dialog busy.
    });
    const delayed = deferred<'waiting'>();
    s.status.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce('ready');
    const call = s.receiver.start();
    void s.receiver.start();
    await call;
    expect(s.start.mock.calls).toEqual([[{ locale: 'zh' }]]);
    expect(s.receiver.state.value).toBe('waiting');
    expect(s.receiver.session.value?.id).toBe('one');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(s.status).toHaveBeenCalledTimes(1);
    expect(s.receiver.secondsRemaining.value).toBe(28);
    delayed.resolve('waiting');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(s.take.mock.calls).toEqual([[{ id: 'one' }]]);
    expect(s.onPhoto).toHaveBeenCalledTimes(1);
    const [file] = s.onPhoto.mock.calls[0];
    expect(file).toMatchObject({ name: 'stencil-photo.jpg', type: 'image/jpeg', size: 4 });
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(jpeg);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(s.status).toHaveBeenCalledTimes(2);
    expect(s.onPhoto).toHaveBeenCalledTimes(1);
  });

  it('closes a session returned after cancellation without polluting a restarted session', async () => {
    const s = setup();
    const first = deferred<StencilPhotoTransferSession>();
    s.start.mockReturnValueOnce(first.promise).mockResolvedValueOnce(transfer('two'));
    const pending = s.receiver.start();
    s.receiver.stop();
    await s.receiver.start();
    first.resolve(transfer());
    await pending;
    expect(s.stop.mock.calls).toEqual([[{ id: 'one' }]]);
    expect(s.receiver.session.value?.id).toBe('two');
    expect(s.receiver.state.value).toBe('waiting');
    expect(s.onPhoto).not.toHaveBeenCalled();
  });

  it('ignores an in-flight take after a mode change, even after the dialog becomes enabled again', async () => {
    const s = setup();
    const bytes = deferred<unknown>();
    s.status.mockResolvedValue('ready');
    s.take.mockReturnValueOnce(bytes.promise);
    await s.receiver.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(s.receiver.state.value).toBe('receiving');
    s.enabled.value = false;
    expect(s.receiver.state.value).toBe('idle');
    expect(s.stop.mock.calls).toEqual([[{ id: 'one' }]]);
    s.enabled.value = true;
    bytes.resolve(jpeg.buffer);
    await flush();
    expect(s.onPhoto).not.toHaveBeenCalled();
  });

  it('expires and cleans up even if the native status request does not respond', async () => {
    const s = setup();
    s.start.mockResolvedValue(transfer('short', 2));
    const polling = deferred<'ready'>();
    s.status.mockReturnValue(polling.promise);
    await s.receiver.start();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(s.receiver.state.value).toBe('expired');
    expect(s.receiver.session.value).toBeNull();
    expect(s.receiver.secondsRemaining.value).toBe(0);
    expect(s.stop.mock.calls).toEqual([[{ id: 'short' }]]);
    polling.resolve('ready');
    await flush();
    expect(s.take).not.toHaveBeenCalled();
    expect(s.onPhoto).not.toHaveBeenCalled();
  });

  it('releases native state on scope disposal and does not receive or retry afterwards', async () => {
    const s = setup();
    await s.receiver.start();
    s.scope.stop();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(s.stop.mock.calls).toEqual([[{ id: 'one' }]]);
    expect(s.status).not.toHaveBeenCalled();
    await s.receiver.start();
    expect(s.start).toHaveBeenCalledTimes(1);
  });

  it('distinguishes lack of a LAN address and unsupported bytes from ordinary waiting', async () => {
    const s = setup();
    s.start.mockRejectedValueOnce('no_lan');
    await s.receiver.start();
    expect(s.receiver.state.value).toBe('no_lan');
    await s.receiver.start();
    s.status.mockResolvedValue('ready');
    s.take.mockResolvedValueOnce([1, 2, 3]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(s.receiver.state.value).toBe('bad_photo');
    expect(s.receiver.session.value).toBeNull();
    expect(s.onPhoto).not.toHaveBeenCalled();
  });

  it('prompts a restart when the running native executable predates the phone transfer command', async () => {
    const s = setup();
    s.start.mockRejectedValueOnce('Command start_stencil_photo_transfer not found');
    await s.receiver.start();
    expect(s.receiver.state.value).toBe('needs_restart');
    expect(s.receiver.session.value).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(s.status).not.toHaveBeenCalled();
  });

  it('cleans up a started session if this native version lacks the status command', async () => {
    const s = setup();
    s.status.mockRejectedValueOnce('Command stencil_photo_transfer_status not found');
    await s.receiver.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(s.receiver.state.value).toBe('needs_restart');
    expect(s.stop.mock.calls).toEqual([[{ id: 'one' }]]);
  });

  it('does not tell the user to restart for unrelated missing commands or service failures', async () => {
    const s = setup();
    for (const error of ['Command generate_stl not found', 'photo transfer socket unavailable', 'expired']) {
      s.start.mockRejectedValueOnce(error);
      await s.receiver.start();
      expect(s.receiver.state.value).toBe(error === 'expired' ? 'expired' : 'failed');
    }
  });

  it('supports the IPC numeric array form and detects the correct image extension', async () => {
    const s = setup();
    await s.receiver.start();
    s.status.mockResolvedValue('ready');
    s.take.mockResolvedValueOnce(png);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(s.onPhoto).toHaveBeenCalledTimes(1);
    expect(s.onPhoto.mock.calls[0][0]).toMatchObject({ name: 'stencil-photo.png', type: 'image/png', size: 8 });
  });
});
