// From app/: node tools/inline-smoke.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('./fixtures/inline.js', import.meta.url))],
  platform: 'browser', format: 'iife', bundle: true, write: false,
  plugins: [{ name: 'local-runtime', setup(b) {
    b.onResolve({ filter: /^#imports$/ }, () => ({ path: 'runtime', namespace: 'mock' }));
    b.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({ contents: `
      export const browser = {runtime: {
        sendMessage: msg => window.background(structuredClone(msg))
      }};
      export const storage = {defineItem: () => ({getValue: async () => ({enabled: true})})};
    ` }));
  } }],
});

// Four seconds of local silent PCM for a real HTMLVideoElement clock.
function clip() {
  const wav = Buffer.alloc(44 + 4 * 16000);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  return wav;
}

async function run() {
  const chrome = process.env.CHROME_PATH || [
    process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA,
  ].filter(Boolean).map(dir => path.join(dir, 'Google/Chrome/Application/chrome.exe')).find(existsSync);
  if (!chrome || !existsSync(chrome)) throw Error('找不到 Chrome，请设置 CHROME_PATH');

  // Keep --dump-dom waiting for the terminal report, including on test failure.
  let hold;
  let finished = false;
  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    switch (req.url) {
      case '/ananas/modules/video/':
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/player.css">
          <body><output id="report"></output><img hidden src="/hold">
          <div class="video-js"><video id="video_html5_api" muted width="640" height="360"></video></div>
          <script src="/inline.js"></script>`);
        break;
      case '/player.css':
        res.setHeader('Content-Type', 'text/css');
        res.end('.video-js{position:relative;width:640px;height:360px}' +
          '.ans-videoquiz{position:absolute;inset:0;background:white;padding:20px}' +
          '.ans-videoquiz label{display:block;margin:12px 0}');
        break;
      case '/inline.js':
        res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
        res.end(bundle.outputFiles[0].contents);
        break;
      case '/clip.wav':
        res.setHeader('Content-Type', 'audio/wav');
        res.end(clip());
        break;
      case '/hold':
        if (finished) res.end();
        else hold = res;
        break;
      case '/finish':
        finished = true;
        res.end();
        hold?.end();
        break;
      default: res.writeHead(404).end();
    }
  });

  const profile = await mkdtemp(path.join(os.tmpdir(), 'zhida-inline-'));
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const url = 'http://127.0.0.1:' + server.address().port + '/ananas/modules/video/';
    const { stdout } = await promisify(execFile)(chrome, [
      '--headless', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
      '--disable-background-networking', '--disable-sync', '--disable-component-update',
      '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--user-data-dir=' + profile, '--dump-dom', url,
    ], { windowsHide: true, timeout: 35000 });
    const report = stdout.match(/<output id="report">([^<]+)<\/output>/)?.[1];
    assert.ok(finished && report, 'Chrome 未返回片中测验结果 ' + stdout.slice(0, 400));
    const { trace, error, pausedAt, resumedAt } = JSON.parse(decodeURIComponent(report));
    console.log('[inline] ' + trace.join(' → '), { pausedAt, resumedAt });
    assert.ok(!error, error);
    assert.deepEqual(trace, ['hello', 'start', 'playing', 'pause', 'quiz', 'answer',
      'submit:ACD', 'removed', 'resumed', 'ended', 'VIDEO_ENDED']);
    assert.ok(Math.abs(resumedAt - pausedAt) < 0.5, '视频没有从原暂停位置继续播放');
    console.log('PASS inline-smoke');
  } finally {
    server.close();
    server.closeAllConnections();
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
}

if (process.argv.includes('--build-only')) console.log('inline-smoke bundled (Chrome not launched)');
else await run();
