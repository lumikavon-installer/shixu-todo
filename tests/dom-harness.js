/** DOM-only harness: executes the real bundled frontend, without a renderer.
 * Dialog APIs, CSS.escape, file reads and downloads are polyfilled. Layout,
 * native focus traps, actual Escape dispatch and OS integration are NOT verified.
 */
import { JSDOM, VirtualConsole } from 'jsdom';
import { build } from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let compiled;
async function bundle() {
  if (!compiled) compiled = (await build({ entryPoints: [path.join(ROOT, 'src/main.js')], bundle: true, format: 'iife', write: false, platform: 'browser', plugins: [{ name: 'native-protocol-test-double', setup(builder) {
    // Monaco's workers/layout require a real browser. This harness does not test
    // the text editor; parser tests and Playwright cover that separate surface.
    builder.onResolve({ filter: /^\.\/text-view\.js$/ }, args => ({ path: args.path, external: true }));
    builder.onResolve({ filter: /^@tauri-apps\/api\/(core|event)$/ }, args => ({ path: args.path, namespace: 'qa-native' }));
    builder.onLoad({ filter: /.*/, namespace: 'qa-native' }, args => ({ contents: args.path.endsWith('/core') ? 'export const invoke=(...args)=>window.__QA_NATIVE__.invoke(...args)' : 'export const listen=(...args)=>window.__QA_NATIVE__.listen(...args)' }));
  } }] })).outputFiles[0].text;
  return compiled;
}
export const KEY = 'shixu-todo-v1';
export const seed = JSON.parse(await fs.readFile(path.join(ROOT, 'tests/fixtures/reference-seed-v1.json'), 'utf8'));
export const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
export async function app({ state = seed, raw, width = 1440, failRead = false, native = null, electron = false, navigationRaw, taskViewRaw } = {}) {
  const errors = [], downloads = [], blobs = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', error => errors.push(error.message));
  const dom = new JSDOM(await fs.readFile(path.join(ROOT, 'index.html'), 'utf8'), { url: 'http://shixu.test', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole });
  const w = dom.window;
  const nativeEvents = new Map(), nativeCalls = [];
  if (native) {
    w.__QA_NATIVE__ = {
      invoke: async (command, args) => { nativeCalls.push({ command, args }); return native(command, args); },
      listen: async (name, callback) => { nativeEvents.set(name, callback); return () => nativeEvents.delete(name); },
    };
    if (electron) w.electronAPI = { invoke: w.__QA_NATIVE__.invoke, on: w.__QA_NATIVE__.listen };
    else w.__TAURI_INTERNALS__ = {};
  }
  w.TextEncoder = TextEncoder;
  w.TextDecoder = TextDecoder;
  w.CSS = { escape: value => String(value).replace(/[^a-zA-Z0-9_-]/g, char => `\\${char}`) };
  w.innerWidth = width;
  const NativeDate = w.Date, epoch = Date.parse('2026-10-13T10:00:00Z');
  w.Date = class extends NativeDate { constructor(...args) { super(...(args.length ? args : [epoch])); } static now() { return epoch; } };
  w.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  w.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new w.Event('close')); };
  w.URL.createObjectURL = blob => { blobs.push(blob); return `blob:qa-${blobs.length}`; };
  w.URL.revokeObjectURL = () => {};
  w.HTMLAnchorElement.prototype.click = function () { downloads.push({ name: this.download, href: this.href }); };
  w.File.prototype.text = function () { return new Promise((resolve, reject) => { const reader = new w.FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(reader.error); reader.readAsText(this); }); };
  if (raw !== undefined) w.localStorage.setItem(KEY, raw);
  else if (state !== null) w.localStorage.setItem(KEY, JSON.stringify(state));
  if (navigationRaw !== undefined) w.localStorage.setItem('shixu-navigation-v1', navigationRaw);
  if (taskViewRaw !== undefined) w.localStorage.setItem('shixu-task-view-v1', taskViewRaw);
  if (failRead) w.Storage.prototype.getItem = () => { throw new Error('QA denied localStorage'); };
  w.eval(await bundle());
  await flush();
  const get = selector => { const element = w.document.querySelector(selector); if (!element) throw new Error(`Missing selector: ${selector}`); return element; };
  const api = {
    window: w, document: w.document, errors, downloads, blobs, nativeCalls,
    get,
    all: selector => [...w.document.querySelectorAll(selector)],
    text: selector => get(selector).textContent,
    open: selector => get(selector).open,
    state: () => JSON.parse(w.localStorage.getItem(KEY)),
    async click(selector) { get(selector).click(); await flush(); },
    async fill(selector, value) { get(selector).value = value; get(selector).dispatchEvent(new w.Event('input', { bubbles: true })); await flush(); },
    async select(selector, value) { get(selector).value = value; get(selector).dispatchEvent(new w.Event('change', { bubbles: true })); await flush(); },
    async key(key, options = {}) { (w.document.activeElement || w.document.body).dispatchEvent(new w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })); await flush(); },
    async cancel(selector) { const dialog = get(selector); const event = new w.Event('cancel', { cancelable: true }); dialog.dispatchEvent(event); if (!event.defaultPrevented) dialog.close(); await flush(); },
    async import(text, name = 'qa.json') { const file = new w.File([text], name, { type: 'application/json' }); Object.defineProperty(get('#importFile'), 'files', { configurable: true, value: [file] }); get('#importFile').dispatchEvent(new w.Event('change', { bubbles: true })); await flush(); },
    async emitNative(name, payload) { if (!nativeEvents.has(name)) throw new Error(`No native listener: ${name}`); nativeEvents.get(name)({ payload }); await flush(); },
    async downloadText(index = blobs.length - 1) { return new Promise((resolve, reject) => { const reader = new w.FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(reader.error); reader.readAsText(blobs[index]); }); },
    async create(title, values = {}) { await api.click('#newTask'); await api.fill('#taskTitle', title); for (const [id, value] of Object.entries(values)) { if (['taskProject','taskPriority'].includes(id)) await api.select(`#${id}`, value); else await api.fill(`#${id}`, value); } await api.click('#saveTask'); },
    close() { dom.window.close(); },
  };
  return api;
}
