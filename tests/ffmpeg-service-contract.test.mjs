import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const calls = {
  logs: [],
  errors: [],
  actionStates: [],
  listeners: [],
  loadOptions: null
};
const statusEl = { textContent: '' };

class FakeFFmpeg {
  on(type, handler) {
    calls.listeners.push(type);
    this.handlers ??= {};
    this.handlers[type] = handler;
  }

  async load(options) {
    calls.loadOptions = options;
    calls.loadCount = (calls.loadCount || 0) + 1;
  }
}

globalThis.window = {
  ViolationHelper: {
    dom: { statusEl },
    config: {
      ffmpeg: {
        coreURL: 'core-url',
        wasmURL: 'wasm-url',
        workerURL: 'worker-url'
      }
    },
    state: { ffmpeg: { ctor: null, instance: null, isReady: false, error: null } },
    services: {},
    utils: {
      log(...messages) {
        calls.logs.push(messages);
      },
      errlog(...messages) {
        calls.errors.push(messages);
      },
      setActionsEnabled(enabled) {
        calls.actionStates.push(enabled);
      }
    }
  }
};
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { serviceWorker: { ready: Promise.resolve() } }
});
globalThis.self = { crossOriginIsolated: true };
globalThis.__loadFfmpeg = async () => ({ FFmpeg: FakeFFmpeg });

const source = await readFile(new URL('../modules/app/ffmpeg-service.js', import.meta.url), 'utf8');
assert.match(source, /await import\('\.\.\/\.\.\/ffmpeg\/index\.js'\)/);
const executableSource = source.replace("import('../../ffmpeg/index.js')", 'globalThis.__loadFfmpeg()');
const moduleUrl = `data:text/javascript;base64,${Buffer.from(executableSource).toString('base64')}`;
const { initializeFfmpegService } = await import(moduleUrl);
await initializeFfmpegService();

const { state, services } = window.ViolationHelper;
assert.strictEqual(state.ffmpeg.ctor, FakeFFmpeg);
assert.deepEqual(Object.keys(services.ffmpeg).sort(), ['instance', 'ready', 'start']);
assert.equal(services.ffmpeg.instance, null);

// 先呼叫 ready() 也會開始載入；重複呼叫只載入一次
const [readyInstance] = await Promise.all([services.ffmpeg.ready(), services.ffmpeg.start(), services.ffmpeg.start()]);
assert.equal(calls.loadCount, 1);
assert.strictEqual(readyInstance, state.ffmpeg.instance);
assert.ok(state.ffmpeg.instance instanceof FakeFFmpeg);
assert.strictEqual(services.ffmpeg.instance, state.ffmpeg.instance);
assert.equal(state.ffmpeg.isReady, true);
assert.deepEqual(calls.listeners, ['log', 'progress']);
assert.deepEqual(calls.loadOptions, {
  coreURL: 'core-url',
  wasmURL: 'wasm-url',
  workerURL: 'worker-url'
});
// 載入完成不可停用按鈕（使用者可能已在 FFmpeg 載入前選好影片）
assert.deepEqual(calls.actionStates, []);
assert.equal(statusEl.textContent, '狀態：FFmpeg 載入完成 ✅');
assert.equal(calls.errors.length, 0);

// 載入失敗時 ready() 拋出錯誤
{
  class BrokenFFmpeg { on() {} async load() { throw new Error('模擬核心載入失敗'); } }
  window.ViolationHelper.services = {};
  window.ViolationHelper.state.ffmpeg = { ctor: null, instance: null, isReady: false, error: null };
  globalThis.__loadFfmpeg = async () => ({ FFmpeg: BrokenFFmpeg });
  const { initializeFfmpegService: init2 } = await import(`${moduleUrl}#broken`);
  await init2();
  await assert.rejects(window.ViolationHelper.services.ffmpeg.ready(), /FFmpeg 無法使用：模擬核心載入失敗/);
}

console.log('ffmpeg service contract passed');