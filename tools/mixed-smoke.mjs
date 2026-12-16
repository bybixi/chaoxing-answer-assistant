// From app/: node tools/mixed-smoke.mjs. No packaged extension or signed-in profile.
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const chrome = process.env.CHROME_PATH || [
  process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA,
].filter(Boolean).map(dir => path.join(dir, 'Google/Chrome/Application/chrome.exe')).find(existsSync);
if (!chrome || !existsSync(chrome)) throw Error('找不到 Chrome，请设置 CHROME_PATH');

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('./fixtures/mixed.js', import.meta.url))],
  bundle: true, write: false, platform: 'browser', format: 'iife',
  plugins: [{ name: 'local-runtime', setup(b) {
    b.onResolve({ filter: /^#imports$/ }, () => ({ path: 'runtime', namespace: 'mock' }));
    b.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({ contents: `
      export const storage = {defineItem: () => ({
        getValue: async () => ({enabled:true, concurrency:1, minGapMs:0, maxGapMs:0})
      })};
      export const browser = {runtime: {
        sendMessage: msg => top.background(window === top ? 0 : 1, structuredClone(msg))
      }};
    ` }));
  } }],
});

// Silent PCM, 600 ms. Only the browser may generate playing / ended.
const wav = Buffer.alloc(44 + 9600);
wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);

const prefix = ['consent', 'start', 'playing1', 'ended1', 'quiz', 'stop', 'probe',
  'answer100', 'answer101'];
const cases = {
  complete: [...prefix, 'filled:BA', 'submit', 'confirm', 'grade:100', 'next',
    'chapter2', 'start', 'playing2', 'ended2', 'count:2'],
  empty: [...prefix, 'filled:B_', 'blocked', 'stop'],
};

async function run(scenario, expected) {
  // Hold the top document load until the browser has recorded its verdict.
  let hold;
  let finished = false;
  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'");
    const route = req.url.split('?')[0];
    if (route === '/hold') {
      if (finished) res.end();
      else hold = res;
    } else if (route === '/finish') {
      finished = true;
      res.end();
      hold?.end();
    } else if (route === '/mixed.js') {
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      res.end(bundle.outputFiles[0].contents);
    } else if (route === '/clip.wav') {
      res.setHeader('Content-Type', 'audio/wav');
      res.end(wav);
    } else if (['/mycourse/studentstudy', '/quiz', '/ananas/modules/video/'].includes(route)) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      const main = route === '/mycourse/studentstudy';
      res.end('<!doctype html><meta charset="utf-8"><body>' +
        (main ? '<output id="report"></output><img src="/hold">' : '') +
        '<script src="/mixed.js"></script>');
    } else res.writeHead(404).end();
  });

  const profile = await mkdtemp(path.join(os.tmpdir(), 'zhida-mixed-'));
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const url = 'http://127.0.0.1:' + server.address().port +
      '/mycourse/studentstudy?courseId=local&scenario=' + scenario;
    const { stdout } = await promisify(execFile)(chrome, [
      '--headless', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
      '--disable-background-networking', '--disable-sync', '--disable-component-update',
      '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--user-data-dir=' + profile, '--dump-dom', url,
    ], { windowsHide: true, timeout: 35000 });
    const report = stdout.match(/<output id="report">([^<]+)<\/output>/)?.[1];
    assert.ok(finished && report, scenario + ': Chrome 未返回结果 ' + stdout.slice(0, 400));
    const { trace, error, detail } = JSON.parse(decodeURIComponent(report));
    console.log('[mixed/' + scenario + '] ' + trace.join(' → '));
    assert.ok(!error, scenario + ': ' + error + ' ' + detail);
    assert.deepEqual(trace, expected, scenario + ': 事件顺序或次数错误 ' + detail);
  } finally {
    server.close();
    server.closeAllConnections();
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
}

for (const [scenario, expected] of Object.entries(cases)) await run(scenario, expected);
console.log('PASS mixed-smoke (2/2)');
