import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const page = readFileSync(new URL('../src-tauri/src/photo_upload.html', import.meta.url), 'utf8');
const program = page.match(/<script nonce="__MASON_NONCE__">([\s\S]*?)<\/script>/)?.[1];

function harness(locale = 'en', pathname = '/photo/sample-token') {
  const elements = new Map(), requests = [], revoked = [], conversions = [];
  function element(id) {
    if (elements.has(id)) return elements.get(id);
    const e = { id, hidden: false, disabled: false, textContent: '', attributes: {}, listeners: {}, files: [],
      addEventListener(name, cb) { this.listeners[name] = cb; },
      removeAttribute(name) { delete this.attributes[name]; },
      setAttribute(name, value) { this.attributes[name] = value; },
      click() { this.listeners.click?.(); },
    };
    elements.set(id, e);
    return e;
  }
  class Xhr {
    upload = {};
    constructor() { requests.push(this); }
    open(method, url) { Object.assign(this, { method, url }); }
    setRequestHeader(name, value) { this.headers = { ...this.headers, [name]: value }; }
    send(body) { this.body = body; }
    abort() { this.aborted = true; this.onabort?.(); }
    reply(status) { this.status = status; this.onload?.(); }
  }
  class PreviewImage {
    naturalWidth = 3264;
    naturalHeight = 2448;
    set src(url) { this.url = url; queueMicrotask(() => this.onload?.()); }
  }
  const services = {
    document: {
      title: '', documentElement: { lang: locale }, getElementById: element,
      querySelectorAll: () => [], addEventListener: () => {},
      createElement: (name) => {
        assert.equal(name, 'canvas');
        const canvas = { getContext: () => ({ fillRect() {}, drawImage() { conversions.push({ width: canvas.width, height: canvas.height }); } }),
          toBlob(cb) { cb(file('image/jpeg', [255,216,255])); } };
        return canvas;
      },
    },
    Image: PreviewImage, XMLHttpRequest: Xhr, Blob,
    URL: { createObjectURL: (_blob) => 'blob:' + Math.random(), revokeObjectURL: (url) => revoked.push(url) },
    location: { pathname }, addEventListener: () => {},
  };
  vm.runInNewContext(program, services);
  const choose = async (photo) => {
    const gallery = element('gallery');
    gallery.files = [photo];
    await gallery.listeners.change();
  };
  return { element, requests, revoked, conversions, choose, title: () => services.document.title };
}

function file(type, prefix, claimedSize) {
  const blob = new Blob([Uint8Array.from(prefix)], { type });
  if (claimedSize !== undefined) Object.defineProperty(blob, 'size', { value: claimedSize });
  return blob;
}
const jpeg = () => file('image/jpeg', [255, 216, 255, 225, 0, 10, 0, 0, 0, 0, 1, 2]);
const heic = () => file('image/heic', [0, 0, 0, 28, 102, 116, 121, 112, 104, 101, 105, 99]);

test('ships a self-contained document with language and nonce placeholders', () => {
  assert.match(page, /<html lang="__MASON_LANG__">/);
  assert.match(page, /<style nonce="__MASON_NONCE__">/);
  assert.ok(program);
  assert.doesNotMatch(page, /(?:src|href)=["'](?:https?:)?\/\//i);
  assert.doesNotMatch(program, /\b(?:innerHTML|localStorage|sessionStorage|cookie|getUserMedia)\b/);
  for (const language of ['zh-CN', 'en', 'ja', 'ko']) assert.ok(harness(language).title());
});

test('keeps an original supported file and posts it once to the current token route', async () => {
  const h = harness();
  const photo = jpeg();
  assert.equal(h.element('send').disabled, true);
  await h.choose(photo);
  assert.equal(h.element('previewFrame').hidden, false);
  assert.equal(h.element('send').disabled, false);
  h.element('send').click(); h.element('send').click();
  assert.equal(h.requests.length, 1);
  const request = h.requests[0];
  assert.equal(request.method, 'POST');
  assert.equal(request.url, '/photo/sample-token');
  assert.equal(request.headers['Content-Type'], 'image/jpeg');
  assert.equal(request.body, photo);
  assert.equal(h.conversions.length, 0);
  request.upload.onprogress({ lengthComputable: true, total: 100, loaded: 40 });
  assert.equal(h.element('progress').value, 40);
  request.reply(200);
  assert.match(h.element('status').textContent, /sent/i);
  assert.equal(h.element('send').disabled, true);
});

test('uses the original byte signature even when mobile does not report the type', async () => {
  const h = harness();
  await h.choose(file('', [137,80,78,71,13,10,26,10,0,0,0,0]));
  h.element('send').click();
  assert.equal(h.requests[0].headers['Content-Type'], 'image/png');
  assert.equal(h.conversions.length, 0);
});

test('converts a decodable HEIC photo only because the transfer does not accept it directly', async () => {
  const h = harness();
  await h.choose(heic());
  h.element('send').click();
  assert.equal(h.conversions.length, 1);
  assert.equal(h.conversions[0].width, 3264);
  assert.equal(h.requests[0].body.type, 'image/jpeg');
});

test('shows explicit retry and renewal states, and aborts the previous upload on cancel', async () => {
  const h = harness();
  await h.choose(jpeg());
  h.element('send').click();
  h.element('cancel').click();
  assert.equal(h.requests[0].aborted, true);
  assert.equal(h.element('send').disabled, false);
  h.element('send').click();
  h.requests[1].reply(413);
  assert.match(h.element('status').textContent, /20 MB/);
  assert.equal(h.element('send').disabled, false);
  h.element('send').click();
  h.requests[2].reply(410);
  assert.match(h.element('status').textContent, /expired/i);
  assert.equal(h.element('send').disabled, true);
  assert.equal(h.element('takeButton').disabled, true);
});
