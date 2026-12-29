import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isLocalChromiumAvailable } from '../scripts/lib/playwright-resolver.ts';
import {
  assertSafeWalkthroughUrl,
  assertWalkthroughIsolation,
  buildScrubbedWalkthroughEnv,
  buildWebVtt,
  formatWebVttTimestamp,
  normalizeWalkthroughCues,
  parseCliStepSpec,
  parseWalkthroughCliArgs,
  probeEncodedVideo,
  recordWalkthrough,
  transcodeWalkthroughVideo,
} from '../scripts/walkthrough-recorder.ts';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');

const tempDirs: string[] = [];

function makeTempDir(prefix = 'leaf-walkthrough-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function hasSystemFfmpeg(): boolean {
  try {
    execFileSync('/usr/bin/ffmpeg', ['-version'], { stdio: 'ignore', timeout: 5_000 });
    execFileSync('/usr/bin/ffprobe', ['-version'], { stdio: 'ignore', timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

function parseMp4TopLevelBoxes(buf: Buffer): Array<{ type: string; offset: number; size: number }> {
  const boxes: Array<{ type: string; offset: number; size: number }> = [];
  let offset = 0;
  while (offset + 8 <= buf.length) {
    let size = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    if (size === 1) {
      if (offset + 16 > buf.length) break;
      size = Number(buf.readBigUInt64BE(offset + 8));
    } else if (size === 0) {
      size = buf.length - offset;
    }
    if (size < 8 || offset + size > buf.length) break;
    boxes.push({ type, offset, size });
    offset += size;
  }
  return boxes;
}

describe('walkthrough-recorder: production isolation, WebVTT chapters, ffmpeg H.264/VP9 transcoding & real headless E2E', () => {
  it('enforces production DB/socket/port isolation, blocks repo ./deliverables/ writes, and scrubs child env', () => {
    const tmp = makeTempDir();
    const safeOut = path.join(tmp, 'demo.mp4');

    // 1. Direct production env keys must fail closed immediately
    assert.throws(
      () =>
        assertWalkthroughIsolation({
          outFile: safeOut,
          env: { LEAF_STATE_DB: '/var/lib/leaf/v4/state.db' },
        }),
      /WALKTHROUGH_PROD_GUARD_BLOCKED/,
    );
    assert.throws(
      () =>
        assertWalkthroughIsolation({
          outFile: safeOut,
          env: { LEAF_STATE_DB: '/var/lib/leaf/cutover/current/state.db' },
        }),
      /WALKTHROUGH_PROD_GUARD_BLOCKED/,
    );
    assert.throws(
      () =>
        assertWalkthroughIsolation({
          outFile: safeOut,
          env: { LEAF_DATA_DIR: '/var/lib/leaf' },
        }),
      /WALKTHROUGH_PROD_GUARD_BLOCKED/,
    );
    assert.throws(
      () =>
        assertWalkthroughIsolation({
          outFile: safeOut,
          env: { LEAF_KERNEL_SOCK: '/run/leaf/kernel.sock' },
        }),
      /WALKTHROUGH_PROD_GUARD_BLOCKED/,
    );
    assert.throws(
      () =>
        assertWalkthroughIsolation({
          outFile: safeOut,
          env: { LEAF_KERNEL_SOCKET: '/var/run/leaf/kernel.sock' },
        }),
      /WALKTHROUGH_PROD_GUARD_BLOCKED/,
    );
    assert.throws(
      () =>
        assertWalkthroughIsolation({
          outFile: safeOut,
          env: { LEAF_CTX_STATE_DB: '/var/lib/leaf/cutover/current/state.db' },
        }),
      /WALKTHROUGH_PROD_GUARD_BLOCKED/,
    );
    assert.throws(
      () =>
        assertWalkthroughIsolation({
          outFile: safeOut,
          env: { LEAF_CTX_DATA_DIR: '/var/lib/leaf' },
        }),
      /WALKTHROUGH_PROD_GUARD_BLOCKED/,
    );
    assert.throws(
      () =>
        assertWalkthroughIsolation({
          outFile: safeOut,
          env: { LEAF_CTX_TRACES_DIR: '/var/lib/leaf/traces' },
        }),
      /WALKTHROUGH_PROD_GUARD_BLOCKED/,
    );

    if (process.platform !== 'win32') {
      const symlinkToProd = path.join(tmp, 'sneaky-state.db');
      fs.symlinkSync('/var/lib/leaf/v4/state.db', symlinkToProd);
      assert.throws(
        () =>
          assertWalkthroughIsolation({
            outFile: safeOut,
            env: { LEAF_STATE_DB: symlinkToProd },
          }),
        /WALKTHROUGH_PROD_GUARD_BLOCKED/,
      );
      assert.throws(
        () =>
          assertWalkthroughIsolation({
            outFile: safeOut,
            env: { LEAF_CTX_STATE_DB: symlinkToProd },
          }),
        /WALKTHROUGH_PROD_GUARD_BLOCKED/,
      );
    }

    // 2. Forgetting `unset LEAF_CTX_PROXY_SOCK` while setting isolated LEAF_STATE_DB / LEAF_KERNEL_SOCK must fail closed
    assert.throws(
      () =>
        assertWalkthroughIsolation({
          outFile: safeOut,
          env: {
            LEAF_STATE_DB: path.join(tmp, 'isolated.db'),
            LEAF_CTX_PROXY_SOCK: '/tmp/leaf-cp-1000/cp-live.sock',
          },
        }),
      /WALKTHROUGH_PROD_GUARD_BLOCKED/,
    );

    // 3. Output path inside prod dirs or inside repo/worktree `./deliverables/` must fail closed
    assert.throws(
      () =>
        assertWalkthroughIsolation({
          outFile: '/var/lib/leaf/demo.mp4',
          env: {},
        }),
      /WALKTHROUGH_PROD_GUARD_BLOCKED/,
    );
    assert.throws(
      () =>
        assertWalkthroughIsolation({
          outFile: path.join(REPO_ROOT, 'deliverables', 'I101', 'demo.mp4'),
          repoRoot: REPO_ROOT,
          env: {},
        }),
      /WALKTHROUGH_INVALID_OUT_FILE/,
    );

    // 4. Production ports (8787, 8790, 3000), prod file:// URLs, and default external URLs must fail closed
    for (const forbiddenUrl of [
      'http://127.0.0.1:8787/',
      'http://localhost:8790/issue/I101',
      'http://127.0.0.1:3000/',
      'file:///var/lib/leaf/v4/state.db',
    ]) {
      assert.throws(
        () => assertSafeWalkthroughUrl(forbiddenUrl, { env: {} }),
        /WALKTHROUGH_PROD_GUARD_BLOCKED/,
      );
    }
    assert.throws(
      () => assertSafeWalkthroughUrl('https://example.com/ external', { env: {} }),
      /WALKTHROUGH_EXTERNAL_URL_BLOCKED/,
    );
    assert.doesNotThrow(() =>
      assertSafeWalkthroughUrl('http://127.0.0.1:43210/overview', { env: {} }),
    );
    assert.doesNotThrow(() =>
      assertSafeWalkthroughUrl(pathToFileURL(path.join(tmp, 'index.html')).href, { env: {} }),
    );

    // 5. Non-production isolated LEAF_CTX_* / LEAF_ACTOR_ID vars pass guard and are scrubbed completely for child processes
    const isolatedWorkerEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      LEAF_CTX_STATE_DB: path.join(tmp, 'ctx-state.db'),
      LEAF_CTX_DATA_DIR: path.join(tmp, 'ctx-data'),
      LEAF_CTX_TRACES_DIR: path.join(tmp, 'ctx-traces'),
      LEAF_CTX_PROXY_SOCK: path.join(tmp, 'proxy.sock'),
      LEAF_ACTOR_ID: 'del-worker-test',
    };
    assert.doesNotThrow(() =>
      assertWalkthroughIsolation({
        outFile: safeOut,
        env: isolatedWorkerEnv,
      }),
    );
    const scrubbed = buildScrubbedWalkthroughEnv(isolatedWorkerEnv);
    assert.equal(scrubbed.LEAF_CTX_STATE_DB, undefined);
    assert.equal(scrubbed.LEAF_CTX_DATA_DIR, undefined);
    assert.equal(scrubbed.LEAF_CTX_TRACES_DIR, undefined);
    assert.equal(scrubbed.LEAF_CTX_PROXY_SOCK, undefined);
    assert.equal(scrubbed.LEAF_ACTOR_ID, undefined);
    assert.equal(scrubbed.PATH, '/usr/bin');
  });

  it('formats monotonic W3C WebVTT chapter subtitles and strictly validates CLI arguments', () => {
    assert.equal(formatWebVttTimestamp(0), '00:00.000');
    assert.equal(formatWebVttTimestamp(4_800), '00:04.800');
    assert.equal(formatWebVttTimestamp(65_432), '01:05.432');
    assert.equal(formatWebVttTimestamp(3_661_009), '01:01:01.009');

    const cues = normalizeWalkthroughCues(
      [
        { label: '首次打开引导：自动勾选唯一就绪引擎', startMs: 42, endMs: 2_380 },
        { label: '点击进入主对话\n顶栏即刻 --> 显示所选模型', startMs: 2_410, endMs: 4_790 },
      ],
      4_850,
    );
    assert.deepEqual(cues, [
      {
        index: 1,
        label: '首次打开引导：自动勾选唯一就绪引擎',
        startMs: 0,
        endMs: 2_410,
      },
      {
        index: 2,
        label: '点击进入主对话 · 顶栏即刻 → 显示所选模型',
        startMs: 2_410,
        endMs: 4_850,
      },
    ]);

    const vtt = buildWebVtt(cues);
    assert.equal(
      vtt,
      [
        'WEBVTT',
        '',
        '1',
        '00:00.000 --> 00:02.410',
        '首次打开引导：自动勾选唯一就绪引擎',
        '',
        '2',
        '00:02.410 --> 00:04.850',
        '点击进入主对话 · 顶栏即刻 → 显示所选模型',
        '',
      ].join('\n'),
    );

    // Smooth tail-frame alignment: <= 400ms snaps flush, while > 400ms (e.g. +1.12s dogfood drift)
    // eases softly and caps extension at <= 600ms so static tail frames never stretch >= 1s.
    const smoothDriftCues = normalizeWalkthroughCues(
      [
        { label: 'Step 1', startMs: 0, endMs: 2_439 },
        { label: 'Step 2', startMs: 2_439, endMs: 4_906 },
        { label: 'Step 3', startMs: 4_906, endMs: 8_223 },
        { label: 'Step 4', startMs: 8_223, endMs: 12_080 },
      ],
      13_200,
    );
    assert.equal(smoothDriftCues[0]?.endMs, 2_439);
    assert.equal(smoothDriftCues[2]?.endMs, 8_223);
    assert.equal(smoothDriftCues[3]?.startMs, 8_223);
    assert.equal(smoothDriftCues[3]?.endMs, 12_660); // 12080 + 400 + round((1120 - 400) * 0.25) = 12660 (+580ms < 1000ms)

    const cappedDriftCues = normalizeWalkthroughCues(
      [{ label: 'Only step', startMs: 0, endMs: 5_000 }],
      8_000,
    );
    assert.equal(cappedDriftCues[0]?.endMs, 5_600); // hard-capped at +600ms

    const negativeDriftCues = normalizeWalkthroughCues(
      [{ label: 'Clipped tail', startMs: 0, endMs: 4_686 }],
      4_600,
    );
    assert.equal(negativeDriftCues[0]?.endMs, 4_600);

    const tmp = makeTempDir();
    const outMp4 = path.join(tmp, 'cli-out.mp4');
    const htmlFile = path.join(tmp, 'page.html');
    const parsed = parseWalkthroughCliArgs([
      '--out',
      outMp4,
      '--html-file',
      htmlFile,
      '--viewport',
      '1280x800',
      '--fps',
      '15',
      '--dwell-ms',
      '900',
      '--step',
      '1. 打开页面|wait:#app',
      '--step',
      '2. 点击确认|click:#confirm',
      '--step',
      '3. 输入指令|fill:#dispatch-input=hello=world',
      '--step',
      '4. 切换皮肤|select:select[data-role="theme"]=dark-ink',
      '--step',
      '5. 回车派发|press:Enter',
      '--json',
    ]);
    assert.equal(parsed.outFile, outMp4);
    assert.equal(parsed.htmlFile, htmlFile);
    assert.equal(parsed.fps, 15);
    assert.equal(parsed.dwellMs, 900);
    assert.equal(parsed.steps.length, 5);
    assert.deepEqual(parsed.steps[1], { label: '2. 点击确认', action: 'click', target: '#confirm' });
    assert.deepEqual(parsed.steps[2], {
      label: '3. 输入指令',
      action: 'fill',
      target: '#dispatch-input',
      value: 'hello=world',
    });
    assert.deepEqual(parsed.steps[3], {
      label: '4. 切换皮肤',
      action: 'select',
      target: 'select[data-role="theme"]',
      value: 'dark-ink',
    });
    assert.deepEqual(parsed.steps[4], {
      label: '5. 回车派发',
      action: 'press',
      target: 'Enter',
    });

    assert.deepEqual(parseCliStepSpec('清空输入|fill:input[name="q"]='), {
      label: '清空输入',
      action: 'fill',
      target: 'input[name="q"]',
      value: '',
    });
    assert.throws(() => parseCliStepSpec('坏填充|fill:#input'), /must use "<selector>=<text>"/);
    assert.throws(() => parseCliStepSpec('空选择器|fill:=abc'), /requires a non-empty selector/);
    assert.throws(() => parseCliStepSpec('坏下拉|select:#theme'), /must use "<selector>=<value>"/);
    assert.throws(() => parseCliStepSpec('空下拉值|select:#theme='), /requires a non-empty value/);
    assert.throws(() => parseCliStepSpec('空按键|press:'), /requires a non-empty target/);
    assert.throws(() => parseCliStepSpec('坏延时|sleep:abc'), /sleep ms must be an integer/);
    assert.throws(() => parseCliStepSpec('未知动作|drag:#a'), /unsupported action "drag"/);

    assert.throws(() => parseWalkthroughCliArgs(['--out', outMp4, '--url', 'http://127.0.0.1:41111', '--fps', '15fps']), /--fps must be an integer/);
    assert.throws(() => parseWalkthroughCliArgs(['--out', outMp4, '--unknown-flag']), /Unknown argument/);
  });

  it('transcodes WebM + optional audio track and auto-downgrades Pass 2 when Pass 1 exceeds maxBytes', (t) => {
    if (!hasSystemFfmpeg()) {
      t.skip('[CAPABILITY_SKIP] /usr/bin/ffmpeg or /usr/bin/ffprobe unavailable');
      return;
    }

    const tmp = makeTempDir();
    const staging = path.join(tmp, 'staging');
    fs.mkdirSync(staging, { recursive: true });
    const env = buildScrubbedWalkthroughEnv(process.env);

    // 1. Odd-width (375x812) raw WebM + narration WAV -> .mp4 (h264 + aac) and .webm (vp9 + opus)
    const rawOddWebm = path.join(tmp, 'raw-odd.webm');
    const narrationWav = path.join(tmp, 'narration.wav');
    execFileSync(
      '/usr/bin/ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'testsrc=size=375x812:rate=15:duration=1.4', '-c:v', 'libvpx', '-b:v', '400k', rawOddWebm],
      { stdio: 'ignore', env },
    );
    execFileSync(
      '/usr/bin/ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.6', narrationWav],
      { stdio: 'ignore', env },
    );

    const outAudioMp4 = path.join(tmp, 'with-audio.mp4');
    const mp4Res = transcodeWalkthroughVideo({
      rawWebmPath: rawOddWebm,
      outFile: outAudioMp4,
      stagingDir: staging,
      format: 'mp4',
      fps: 15,
      crf: 26,
      maxWidth: 1280,
      maxBytes: 3_670_016,
      hardMaxBytes: 4_194_304,
      allowLarge: false,
      audioFile: narrationWav,
      ffmpegPath: '/usr/bin/ffmpeg',
      ffprobePath: '/usr/bin/ffprobe',
      env,
    });
    assert.equal(mp4Res.downgraded, false);
    assert.equal(mp4Res.probe?.codecName, 'h264');
    assert.equal(mp4Res.probe?.pixFmt, 'yuv420p');
    assert.equal(mp4Res.probe?.audioCodecName, 'aac');
    assert.equal(mp4Res.probe?.width, 374);
    assert.equal(mp4Res.probe?.height, 810);

    const outWebm = path.join(tmp, 'with-audio.webm');
    const webmRes = transcodeWalkthroughVideo({
      rawWebmPath: rawOddWebm,
      outFile: outWebm,
      stagingDir: staging,
      format: 'webm',
      fps: 15,
      crf: 34,
      maxWidth: 1280,
      maxBytes: 3_670_016,
      hardMaxBytes: 4_194_304,
      allowLarge: false,
      audioFile: narrationWav,
      ffmpegPath: '/usr/bin/ffmpeg',
      ffprobePath: '/usr/bin/ffprobe',
      env,
    });
    assert.equal(webmRes.probe?.codecName, 'vp9');
    assert.equal(webmRes.probe?.pixFmt, 'yuv420p');
    assert.equal(webmRes.probe?.audioCodecName, 'opus');

    // 2. Force Pass 1 > maxBytes on a noisy 1280x800 clip to verify automatic Pass 2 downgrade (fps=10, crf=30, width=1024)
    const noisyRawWebm = path.join(tmp, 'noisy-raw.webm');
    execFileSync(
      '/usr/bin/ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=1280x800:rate=20:duration=2.0',
        '-c:v',
        'libvpx',
        '-b:v',
        '1500k',
        noisyRawWebm,
      ],
      { stdio: 'ignore', env },
    );

    // Baseline Pass 1 probe so our soft ceiling deterministically sits below Pass 1 and above Pass 2
    const baselineOut = path.join(tmp, 'baseline.mp4');
    const baseline = transcodeWalkthroughVideo({
      rawWebmPath: noisyRawWebm,
      outFile: baselineOut,
      stagingDir: staging,
      format: 'mp4',
      fps: 15,
      crf: 22,
      maxWidth: 1280,
      maxBytes: 3_670_016,
      hardMaxBytes: 4_194_304,
      allowLarge: false,
      ffmpegPath: '/usr/bin/ffmpeg',
      ffprobePath: '/usr/bin/ffprobe',
      env,
    });
    assert.ok(baseline.pass1Bytes > 4_000, `Expected non-trivial baseline mp4 size, got ${baseline.pass1Bytes}`);

    const downgradedOut = path.join(tmp, 'downgraded.mp4');
    const softBudget = Math.floor(baseline.pass1Bytes * 0.85);
    const downgradedRes = transcodeWalkthroughVideo({
      rawWebmPath: noisyRawWebm,
      outFile: downgradedOut,
      stagingDir: staging,
      format: 'mp4',
      fps: 15,
      crf: 22,
      maxWidth: 1280,
      maxBytes: softBudget,
      hardMaxBytes: baseline.pass1Bytes * 2,
      allowLarge: false,
      ffmpegPath: '/usr/bin/ffmpeg',
      ffprobePath: '/usr/bin/ffprobe',
      env,
    });
    assert.equal(downgradedRes.downgraded, true);
    assert.equal(downgradedRes.effectiveFps, 10);
    assert.equal(downgradedRes.effectiveCrf, 30);
    assert.equal(downgradedRes.probe?.width, 1024);
    assert.ok(
      downgradedRes.bytes < downgradedRes.pass1Bytes,
      `Expected Pass 2 size (${downgradedRes.bytes}) < Pass 1 size (${downgradedRes.pass1Bytes})`,
    );

    // 3. Hard ceiling exceeded without allowLarge fails closed and leaves zero partial output file
    const rejectedOut = path.join(tmp, 'rejected-oversize.mp4');
    assert.throws(
      () =>
        transcodeWalkthroughVideo({
          rawWebmPath: noisyRawWebm,
          outFile: rejectedOut,
          stagingDir: staging,
          format: 'mp4',
          fps: 15,
          crf: 26,
          maxWidth: 1280,
          maxBytes: 512,
          hardMaxBytes: 768,
          allowLarge: false,
          ffmpegPath: '/usr/bin/ffmpeg',
          ffprobePath: '/usr/bin/ffprobe',
          env,
        }),
      /WALKTHROUGH_MAX_BYTES_EXCEEDED/,
    );
    assert.equal(fs.existsSync(rejectedOut), false);
  });

  it('records a real 3-5s headless Playwright walkthrough of offline static HTML with 2 step() chapters, click ripple, H.264 yuv420p +faststart MP4, and WebVTT cleanup', async (t) => {
    const chromium = isLocalChromiumAvailable({ repoRoot: REPO_ROOT });
    if (!chromium.available || !hasSystemFfmpeg()) {
      t.skip(`[CAPABILITY_SKIP] Headless Chromium or ffmpeg unavailable (${chromium.reason})`);
      return;
    }

    const tmp = makeTempDir();
    const isolatedTmpBase = path.join(tmp, 'isolated-tmpdir');
    const outDir = path.join(tmp, 'deliverables-sim');
    fs.mkdirSync(isolatedTmpBase, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const htmlPath = path.join(tmp, 'fixture-walkthrough.html');
    fs.writeFileSync(
      htmlPath,
      [
        '<!doctype html>',
        '<html lang="zh-CN">',
        '<head>',
        '  <meta charset="utf-8">',
        '  <title>Walkthrough Offline Self-Test</title>',
        '  <style>',
        '    body { margin: 0; padding: 48px; background: #f5f7f6; color: #16211c; font-family: system-ui, sans-serif; transition: background 120ms ease; }',
        '    body[data-theme="dark-ink"] { background: #141817; color: #edf3f0; }',
        '    .card { max-width: 640px; background: #ffffff; border: 1px solid #d7e0db; border-radius: 14px; padding: 28px 32px; box-shadow: 0 6px 24px rgba(18, 32, 25, 0.06); }',
        '    body[data-theme="dark-ink"] .card { background: #1d2421; border-color: #2f3b36; }',
        '    .badge { display: inline-block; padding: 4px 12px; border-radius: 999px; font-size: 13px; font-weight: 600; background: #eef3f0; color: #3a5246; }',
        '    .badge.done { background: #dff3e8; color: #145a3c; }',
        '    h1 { margin: 16px 0 8px; font-size: 22px; }',
        '    p { margin: 0 0 18px; color: #4d5f56; line-height: 1.55; }',
        '    body[data-theme="dark-ink"] p { color: #b5c4bc; }',
        '    .controls { display: flex; gap: 12px; align-items: center; margin-bottom: 16px; }',
        '    select, input { padding: 8px 12px; border-radius: 8px; border: 1px solid #c3d0c9; font-size: 14px; }',
        '    button { padding: 10px 20px; border-radius: 8px; border: none; background: #176444; color: #ffffff; font-size: 15px; font-weight: 600; cursor: pointer; }',
        '  </style>',
        '</head>',
        '<body data-theme="light">',
        '  <div class="card" id="walkthrough-card">',
        '    <span class="badge" id="status-badge">待确认引擎配置</span>',
        '    <h1>离线走查自测面板</h1>',
        '    <p id="detail-copy">点击下方按钮验证录制器点击波纹圆环、章节打点与 H.264 硬解输出。</p>',
        '    <div class="controls">',
        '      <select id="theme-select" data-role="theme">',
        '        <option value="light">Leaf Light</option>',
        '        <option value="dark-ink">Ink Dark</option>',
        '      </select>',
        '      <input id="dispatch-input" type="text" placeholder="输入走查命令" />',
        '    </div>',
        '    <button id="confirm-btn" type="button">确认并同步顶栏状态</button>',
        '  </div>',
        '  <script>',
        '    document.getElementById("confirm-btn").addEventListener("click", () => {',
        '      const badge = document.getElementById("status-badge");',
        '      badge.textContent = "已同步默认引擎";',
        '      badge.className = "badge done";',
        '      document.getElementById("detail-copy").textContent = "状态切换完成：已生成同步 WebVTT 章节字幕。";',
        '    });',
        '    document.getElementById("theme-select").addEventListener("change", (ev) => {',
        '      document.body.setAttribute("data-theme", ev.target.value);',
        '      document.getElementById("detail-copy").textContent = "已切换主题：" + ev.target.value;',
        '    });',
        '    document.getElementById("dispatch-input").addEventListener("keydown", (ev) => {',
        '      if (ev.key === "Enter") {',
        '        document.getElementById("status-badge").textContent = "已派发：" + ev.target.value;',
        '      }',
        '    });',
        '  </script>',
        '</body>',
        '</html>',
      ].join('\n'),
      'utf8',
    );

    const outMp4 = path.join(outDir, 'onboarding-walkthrough.mp4');
    let observedRippleCount = 0;
    let observedFocusRingCount = 0;

    const result = await recordWalkthrough(
      {
        outFile: outMp4,
        viewport: { width: 1280, height: 800 },
        fps: 15,
        dwellMs: 1_600,
        highlightClicks: true,
        repoRoot: REPO_ROOT,
        env: {
          ...buildScrubbedWalkthroughEnv(process.env),
          ...(process.env.LEAF_DELIVERABLES_DIR ? { LEAF_DELIVERABLES_DIR: process.env.LEAF_DELIVERABLES_DIR } : {}),
          TMPDIR: isolatedTmpBase,
        },
      },
      async ({ page, step }) => {
        await step('首次打开走查面板：展示待确认引擎卡片初始态', async () => {
          await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load' });
          await page.locator('#walkthrough-card').waitFor({ state: 'visible' });
          assert.equal(await page.locator('#status-badge').textContent(), '待确认引擎配置');
        });

        await step('点击确认按钮并切换主题下拉：触发绿色波纹与 select 聚焦环', async () => {
          await page.locator('#confirm-btn').click();
          assert.equal(await page.locator('#status-badge').textContent(), '已同步默认引擎');
          await page.locator('#theme-select').selectOption('dark-ink');
          assert.equal(await page.locator('body').getAttribute('data-theme'), 'dark-ink');
          const counts = await page.evaluate(() => {
            const w = globalThis as unknown as {
              __leafWalkthroughRippleCount?: number;
              __leafWalkthroughFocusRingCount?: number;
            };
            return {
              ripple: w.__leafWalkthroughRippleCount ?? 0,
              focusRing: w.__leafWalkthroughFocusRingCount ?? 0,
            };
          });
          observedRippleCount = counts.ripple;
          observedFocusRingCount = counts.focusRing;
        });
      },
    );

    // 1. Both click ripple and selectOption() change focus ring genuinely fired in the real Chromium page
    assert.ok(observedFocusRingCount >= 1, `Expected select focus ring count >= 1, got ${observedFocusRingCount}`);
    assert.ok(observedRippleCount >= 2, `Expected total click+focus indicator count >= 2, got ${observedRippleCount}`);

    // 2. Both .mp4 and sibling .vtt exist with zero stray staging files in outDir
    const expectedVtt = path.join(outDir, 'onboarding-walkthrough.vtt');
    assert.equal(result.outFile, outMp4);
    assert.equal(result.vttFile, expectedVtt);
    assert.equal(fs.existsSync(outMp4), true);
    assert.equal(fs.existsSync(expectedVtt), true);
    assert.deepEqual(fs.readdirSync(outDir).sort(), ['onboarding-walkthrough.mp4', 'onboarding-walkthrough.vtt']);

    // 3. ffprobe confirms H.264 + yuv420p + 1280x800 + ~3-5s duration + compact byte size
    const probed = probeEncodedVideo(outMp4, '/usr/bin/ffprobe', buildScrubbedWalkthroughEnv(process.env));
    assert.ok(probed, 'Expected ffprobe metadata on encoded MP4');
    assert.equal(probed.codecName, 'h264');
    assert.equal(probed.pixFmt, 'yuv420p');
    assert.equal(probed.width, 1280);
    assert.equal(probed.height, 800);
    assert.ok(
      probed.durationSec !== null && probed.durationSec >= 2.8 && probed.durationSec <= 7.5,
      `Expected ~3-5s video duration, got ${String(probed.durationSec)}s`,
    );
    assert.ok(
      result.bytes >= 2_000 && result.bytes <= 1024 * 1024,
      `Expected compact MP4 size in [2 KiB, 1 MiB], got ${result.bytes} bytes`,
    );
    assert.equal(result.downgraded, false);
    assert.equal(typeof result.durationDriftMs, 'number');
    assert.equal(
      result.durationDriftMs,
      Math.round(probed.durationSec! * 1000) - result.timings.recordMs,
    );

    // 4. Binary ISO BMFF header verification: starts with `ftyp` and `+faststart` placed `moov` before `mdat`
    const mp4Buf = fs.readFileSync(outMp4);
    const boxes = parseMp4TopLevelBoxes(mp4Buf);
    assert.equal(boxes[0]?.type, 'ftyp', `Expected MP4 to start with ftyp box, got ${JSON.stringify(boxes)}`);
    const moovBox = boxes.find((b) => b.type === 'moov');
    const mdatBox = boxes.find((b) => b.type === 'mdat');
    assert.ok(moovBox && mdatBox, `Expected both moov and mdat boxes in MP4, got ${JSON.stringify(boxes)}`);
    assert.ok(
      moovBox.offset < mdatBox.offset,
      `Expected +faststart moov offset (${moovBox.offset}) < mdat offset (${mdatBox.offset})`,
    );

    // 5. WebVTT format & 2 chapter cues validation
    const vttText = fs.readFileSync(expectedVtt, 'utf8');
    const vttBlocks = vttText.trim().split(/\n\n+/);
    assert.equal(vttBlocks[0], 'WEBVTT');
    assert.equal(vttBlocks.length, 3, `Expected WEBVTT header + 2 chapter blocks:\n${vttText}`);
    const cueLineRe = /^(\d+)\n(\d{2}:\d{2}\.\d{3}) --> (\d{2}:\d{2}\.\d{3})\n(.+)$/;
    const m1 = cueLineRe.exec(vttBlocks[1]!);
    const m2 = cueLineRe.exec(vttBlocks[2]!);
    assert.ok(m1, `Invalid cue 1 block:\n${vttBlocks[1]}`);
    assert.ok(m2, `Invalid cue 2 block:\n${vttBlocks[2]}`);
    assert.equal(m1[1], '1');
    assert.equal(m1[2], '00:00.000');
    assert.equal(m1[4], '首次打开走查面板：展示待确认引擎卡片初始态');
    assert.equal(m2[1], '2');
    assert.equal(m2[2], m1[3], 'Expected chapter 2 start timestamp to join seamlessly with chapter 1 end');
    assert.equal(m2[4], '点击确认按钮并切换主题下拉：触发绿色波纹与 select 聚焦环');

    // 6. Temporary staging & isolated Chromium HOME directories inside TMPDIR were completely cleaned up
    const leftoverTmp = fs
      .readdirSync(isolatedTmpBase)
      .filter((name) => name.startsWith('leaf-walkthrough-') || name.startsWith('leaf-chromium-home-'));
    assert.deepEqual(leftoverTmp, [], `Expected zero leftover temp dirs in TMPDIR, found: ${leftoverTmp.join(', ')}`);

    // 7. CLI entrypoint (`walkthrough-recorder.ts --out ... --html-file ... --step ... --json`) works end-to-end with fill/select/press
    const cliOutMp4 = path.join(outDir, 'cli-demo.mp4');
    const cliStdout = execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'scripts', 'walkthrough-recorder.ts'),
        '--out',
        cliOutMp4,
        '--html-file',
        htmlPath,
        '--dwell-ms',
        '400',
        '--step',
        '1. 打开页面|wait:#walkthrough-card',
        '--step',
        '2. 切换深色皮肤|select:select[data-role="theme"]=dark-ink',
        '--step',
        '3. 输入快速派发指令|fill:#dispatch-input=verify-cli-walkthrough',
        '--step',
        '4. 回车提交指令|press:Enter',
        '--json',
      ],
      {
        encoding: 'utf8',
        env: {
          ...buildScrubbedWalkthroughEnv(process.env),
          TMPDIR: isolatedTmpBase,
        },
        timeout: 45_000,
      },
    );
    const cliReport = JSON.parse(cliStdout) as {
      outFile: string;
      vttFile: string | null;
      bytes: number;
      durationDriftMs: number | null;
      cues: Array<{ label: string }>;
      probe: { codecName: string | null; pixFmt: string | null } | null;
    };
    assert.equal(cliReport.outFile, cliOutMp4);
    assert.equal(cliReport.vttFile, path.join(outDir, 'cli-demo.vtt'));
    assert.ok(cliReport.bytes > 1_000);
    assert.equal(typeof cliReport.durationDriftMs, 'number');
    assert.equal(cliReport.cues.length, 4);
    assert.equal(cliReport.probe?.codecName, 'h264');
    assert.equal(cliReport.probe?.pixFmt, 'yuv420p');
  });
});
