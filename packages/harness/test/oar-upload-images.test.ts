import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import {
  BUILTIN_CLI_PROVIDER_SPECS,
  LocalProcessSpawner,
  TemplateCliDriver,
  buildCodexCliArgs,
  createHarnessDriverRegistry,
  createHarnessSession,
  oarUploadImages,
} from '../src/index.ts';

const MiB = 1024 * 1024;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

it('applies the 25 MiB limit per original and reports each rejected image without dropping its neighbors', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-uploads-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const images = path.join(root, 'images');
  fs.mkdirSync(images);
  const env = { LEAF_UPLOADS_DIR: root };
  const policy = { roBinds: [images] };
  function upload(key: string, contents: Buffer, size = contents.length) {
    const file = path.join(images, key.repeat(64) + '.png');
    fs.writeFileSync(file, contents);
    fs.truncateSync(file, size);
    return '/api/images/' + key.repeat(64);
  }
  const first = upload('a', png, 6 * MiB);
  const second = upload('b', png, 6 * MiB);
  const largest = upload('c', png, 25 * MiB);
  const oversize = upload('d', png, 25 * MiB + 1);
  const invalid = upload('e', Buffer.from('text'));
  const animated = upload('f', Buffer.from('GIF89a'), 4 * MiB);
  const urls = [first, oversize, invalid, second, largest, animated];
  {
    using input = await oarUploadImages('oar-claude', urls, env, root, policy);
    assert.deepEqual(input.warnings, [
      { url: oversize, code: 'FILE_TOO_LARGE' },
      { url: invalid, code: 'INVALID_IMAGE' },
      { url: animated, code: 'BASE64_TOO_LARGE' },
    ]);
    assert.deepEqual(input.artifacts.map(a => a.id), ['a', 'b', 'c'].map(key => key.repeat(64) + '.png'));
    for (const image of input.artifacts) {
      assert.ok(fs.statSync(image.path!).size <= 500 * 1024);
    }
    const cold = await import('../../platform/src/screen-image.ts?cold');
    const rendered = await cold.renderScreenImage(fs.readFileSync(path.join(images, input.artifacts[0]!.id)), 'image/png');
    assert.equal(rendered?.data, fs.readFileSync(input.artifacts[0]!.path!, 'base64'));
    assert.doesNotMatch(input.prompt('look').text, /\.screen-|\.png/);
  }
  assert.equal(fs.readdirSync(images).length, urls.length);
  assert.equal(fs.statSync(path.join(images, 'c'.repeat(64) + '.png')).size, 25 * MiB);
});

it('converts a legacy bitmap to a native image only after checking access and removes the temporary copy', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-uploads-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const images = path.join(root, 'images');
  fs.mkdirSync(images);
  const key = 'b'.repeat(64), file = path.join(images, key + '.bmp');
  const env = { LEAF_UPLOADS_DIR: root };
  const urls = ['/api/images/' + key];
  fs.writeFileSync(file, Buffer.from('424d3a00000000000000360000002800000001000000010000000100180000000000040000000000000000000000000000000000000033445500', 'hex'));
  {
    using denied = await oarUploadImages('oar-claude', urls, env, root, { roBinds: [images], denyRead: [file] });
    assert.equal(denied.artifacts.length, 0);
    assert.equal(denied.warnings[0]?.code, 'ACCESS_DENIED');
    using input = await oarUploadImages('oar-claude', urls, env, root, { roBinds: [images] });
    assert.equal(input.artifacts[0]?.mimeType, 'image/webp');
    assert.equal(fs.readFileSync(input.artifacts[0]!.path!).toString('ascii', 8, 12), 'WEBP');
  }
  assert.deepEqual(fs.readdirSync(images), [key + '.bmp']);
});

it('attaches native pre-compressed WebP for oar-agy and resolves symlinked LEAF_UPLOADS_DIR for fallback drivers', async t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-uploads-symlink-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const realUploads = path.join(base, 'real-uploads');
  const images = path.join(realUploads, 'images');
  fs.mkdirSync(images, { recursive: true });
  const linkedUploads = path.join(base, 'linked-uploads');
  fs.symlinkSync(realUploads, linkedUploads);

  const goldenPng = fs.readFileSync(new URL('../../../apps/console/e2e/golden/01-overview-3pane.png', import.meta.url));
  const largeId = '1'.repeat(64);
  const largeFile = path.join(images, largeId + '.png');
  fs.writeFileSync(largeFile, goldenPng);
  const { renderScreenImage, SCREEN_IMAGE_SUFFIX } = await import('../../platform/src/index.ts');
  const rendered = await renderScreenImage(goldenPng, 'image/png');
  assert.ok(rendered && rendered.mimeType === 'image/webp');
  const screenFile = path.join(images, largeId + SCREEN_IMAGE_SUFFIX);
  fs.writeFileSync(screenFile, rendered.data, 'base64');

  const smallId = '2'.repeat(64);
  const smallFile = path.join(images, smallId + '.png');
  fs.writeFileSync(smallFile, png);

  const env = { LEAF_UPLOADS_DIR: linkedUploads };
  const rawLargePath = path.join(linkedUploads, 'images', largeId + '.png');
  const urls = ['/api/images/' + largeId, '/api/images/' + smallId];

  // 1. oar-agy delivers native artifacts (pre-compressed WebP + small PNG) even across a symlinked uploads root
  {
    using agyAcp = await oarUploadImages('oar-agy', urls, env, base, { roBinds: [images] });
    assert.equal(agyAcp.warnings.length, 0);
    assert.equal(agyAcp.temporaryFiles.length, 0);
    assert.deepEqual(
      agyAcp.artifacts.map((a) => ({ id: a.id, path: a.path, mimeType: a.mimeType })),
      [
        { id: largeId + '.png', path: screenFile, mimeType: 'image/webp' },
        { id: smallId + '.png', path: smallFile, mimeType: 'image/png' },
      ],
    );
    const out = agyAcp.prompt(`raw (${rawLargePath}) real (${largeFile})`);
    assert.equal(out.text, `raw (${screenFile}) real (${screenFile})`);
    assert.equal(out.artifacts?.length, 2);
  }

  // 2. agy-stream-json rewrites both symlinked and canonical paths to the pre-compressed .screen-v2.webp
  {
    using agyStream = await oarUploadImages('agy-stream-json', urls, env, base, { roBinds: [images] });
    assert.equal(agyStream.artifacts.length, 0);
    assert.equal(agyStream.temporaryFiles.length, 0);
    assert.deepEqual(agyStream.prompt(`look (${rawLargePath}) and (${largeFile})`), {
      text: `look (${screenFile}) and (${screenFile})`,
    });
  }

  // 3. A redirected symlink child `images/` directory MUST still be refused fail-closed
  const redirectedRoot = path.join(base, 'redirected-uploads');
  fs.mkdirSync(redirectedRoot);
  fs.symlinkSync(images, path.join(redirectedRoot, 'images'));
  {
    using denied = await oarUploadImages('oar-agy', ['/api/images/' + largeId], { LEAF_UPLOADS_DIR: redirectedRoot }, base);
    assert.equal(denied.artifacts.length, 0);
    assert.deepEqual(denied.warnings, [{ url: '/api/images/' + largeId, code: 'ACCESS_DENIED' }]);
  }
});

it('routes agy / agy-cli to oar-agy by default and passes --image flags for codex-exec', async (t) => {
  const reg = createHarnessDriverRegistry();
  assert.equal(reg.resolve('agy')?.id, 'oar-agy');
  assert.equal(reg.resolve('agy-cli')?.id, 'oar-agy');
  assert.equal(reg.resolve({ model: 'agy/gemini-4-neon', env: {} })?.id, 'oar-agy');
  assert.equal(reg.resolve({ env: { LEAF_HARNESS_DRIVER: 'agy-stream-json' } })?.id, 'agy-stream-json');

  // 1. buildCodexCliArgs injects --image before trailing - (and after resume on resumed turns)
  const freshArgs = buildCodexCliArgs({
    model: 'codex-exec/gpt-5',
    sandboxMode: 'read_only',
    imagePaths: ['/tmp/shot-1.webp', '', '  /tmp/shot-2.png  '],
  });
  assert.equal(freshArgs[freshArgs.length - 1], '-');
  assert.deepEqual(
    freshArgs.filter((tok, idx) => tok === '--image' || freshArgs[idx - 1] === '--image'),
    ['--image', '/tmp/shot-1.webp', '--image', '/tmp/shot-2.png'],
  );
  assert.ok(freshArgs.indexOf('--image') < freshArgs.indexOf('--sandbox'));

  const resumeArgs = buildCodexCliArgs({
    resumeSessionId: 'thr-resume-1',
    sandboxMode: 'read_only',
    imagePaths: ['/tmp/shot-resume.webp'],
  });
  const resumeIdx = resumeArgs.indexOf('resume');
  assert.ok(resumeIdx > 0);
  assert.deepEqual(resumeArgs.slice(resumeIdx, resumeIdx + 5), ['resume', '--image', '/tmp/shot-resume.webp', 'thr-resume-1', '-']);

  // 2. oarUploadImages treats codex-exec / cli-codex as native image drivers and TemplateCliDriver passes --image on spawn
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-exec-images-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const images = path.join(tmp, 'images');
  fs.mkdirSync(images, { recursive: true });
  const imgId = '3'.repeat(64);
  const imgFile = path.join(images, imgId + '.png');
  fs.writeFileSync(imgFile, png);

  const env = { LEAF_UPLOADS_DIR: tmp };
  for (const driverId of ['codex-exec', 'cli-codex'] as const) {
    using input = await oarUploadImages(driverId, ['/api/images/' + imgId], env, tmp, { roBinds: [images] });
    assert.equal(input.warnings.length, 0);
    assert.equal(input.artifacts.length, 1);
    assert.equal(input.artifacts[0]!.path, imgFile);
  }

  const codexSpec = BUILTIN_CLI_PROVIDER_SPECS.find((s) => s.provider === 'codex')!;
  const argvLogPath = path.join(tmp, 'codex-argvs.jsonl');
  const fakeCodex = path.join(tmp, 'fake-codex.mjs');
  fs.writeFileSync(
    fakeCodex,
    `import fs from "node:fs";
for await (const _chunk of process.stdin) {}
fs.appendFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(process.argv.slice(2)) + "\\n");
console.log(JSON.stringify({ type: "thread.started", thread_id: "thr-codex-img-1" }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "saw-image" } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
`,
  );
  const localSpawner = new LocalProcessSpawner();
  const nodeRedirectSpawner = {
    kind: localSpawner.kind,
    spawn: (req: Parameters<LocalProcessSpawner['spawn']>[0]) =>
      localSpawner.spawn({ ...req, bin: process.execPath, args: [fakeCodex, ...req.args] }),
  };

  for (const prebuilt of [false, true]) {
    const driver = new TemplateCliDriver({
      id: 'codex-exec',
      spec: { ...codexSpec, bin: process.execPath },
      spawner: nodeRedirectSpawner,
      ...(prebuilt ? { args: ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only', '-'] } : {}),
    });
    assert.equal(driver.capabilities().refusedOptions.images, undefined);
    const spi = await driver.open({ cwd: tmp, sandboxMode: 'read_only', images: true });
    const session = createHarnessSession(spi, { cwd: tmp });
    try {
      const done = new Promise<any>((resolve) => {
        const unsub = session.events((ev) => {
          if (ev.type === 'turn_ended') {
            unsub();
            resolve(ev);
          }
        });
      });
      const res = await session.prompt({
        inputId: 'codex-img-turn',
        text: 'inspect image',
        artifacts: [{ kind: 'image', id: imgId + '.png', path: imgFile, mimeType: 'image/png' }],
      });
      assert.equal(res.ok, true);
      const end = await done;
      assert.equal(end?.type, 'turn_ended');
      assert.equal(end?.outcome, 'completed');
    } finally {
      await session.seal({ reason: 'close' });
    }
  }
  const spawnedArgvs = fs
    .readFileSync(argvLogPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as string[]);
  assert.equal(spawnedArgvs.length, 2);
  for (const argv of spawnedArgvs) {
    const idx = argv.indexOf('--image');
    assert.ok(idx > 0, `expected --image in ${JSON.stringify(argv)}`);
    assert.equal(argv[idx + 1], imgFile);
    assert.equal(argv[argv.length - 1], '-');
  }
});

it('attaches verified local IM /api/attachments/ images natively while keeping size, MIME, and denyRead checks intact', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-im-attachments-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const goldenPng = fs.readFileSync(new URL('../../../apps/console/e2e/golden/01-overview-3pane.png', import.meta.url));
  const largeFile = path.join(root, 'om_large_图.png');
  const smallFile = path.join(root, 'om_small.png');
  const invalidFile = path.join(root, 'om_bad.png');
  const oversizeFile = path.join(root, 'om_oversize.png');
  fs.writeFileSync(largeFile, goldenPng);
  fs.writeFileSync(smallFile, png);
  fs.writeFileSync(invalidFile, Buffer.from('not-an-image'));
  fs.writeFileSync(oversizeFile, png);
  fs.truncateSync(oversizeFile, 10 * MiB + 1);

  const largeUrl = '/api/attachments/' + encodeURIComponent(path.basename(largeFile));
  const smallUrl = '/api/attachments/' + encodeURIComponent(path.basename(smallFile));
  const invalidUrl = '/api/attachments/' + encodeURIComponent(path.basename(invalidFile));
  const oversizeUrl = '/api/attachments/' + encodeURIComponent(path.basename(oversizeFile));
  const env = { LEAF_ATTACHMENTS_DIR: root };
  const policy = { roBinds: [root] };

  // Native drivers attach both resized WebP and small original IM images natively
  for (const driverId of ['oar-agy', 'oar-claude', 'oar-codex', 'oar-pi', 'codex-exec', 'cli-codex'] as const) {
    using input = await oarUploadImages(driverId, [largeUrl, smallUrl, invalidUrl, oversizeUrl], env, root, policy);
    assert.deepEqual(input.warnings, [
      { url: invalidUrl, code: 'INVALID_IMAGE' },
      { url: oversizeUrl, code: 'FILE_TOO_LARGE' },
    ]);
    assert.equal(input.artifacts.length, 2, `expected 2 native IM artifacts for ${driverId}`);
    assert.equal(input.artifacts[0]!.id, path.basename(largeFile));
    assert.equal(input.artifacts[0]!.mimeType, 'image/webp');
    assert.equal(path.extname(input.artifacts[0]!.path!), '.webp');
    assert.equal(input.artifacts[1]!.id, path.basename(smallFile));
    assert.equal(input.artifacts[1]!.path, smallFile);
    assert.equal(input.artifacts[1]!.mimeType, 'image/png');
    const out = input.prompt(`see (${largeFile}) and (${smallFile})`);
    assert.equal(out.artifacts?.length, 2);
    assert.ok(out.text.includes(`(${input.artifacts[0]!.path})`));
    assert.ok(out.text.includes(`(${smallFile})`));
    assert.match(out.text, /<image-unavailable url="[^"]+" code="INVALID_IMAGE">/);
    assert.match(out.text, /<image-unavailable url="[^"]+" code="FILE_TOO_LARGE">/);
  }

  // denyRead blocks IM images fail-closed and reports ACCESS_DENIED on native drivers
  {
    using denied = await oarUploadImages('oar-agy', [largeUrl], env, root, { roBinds: [root], denyRead: [largeFile] });
    assert.equal(denied.artifacts.length, 0);
    assert.deepEqual(denied.warnings, [{ url: largeUrl, code: 'ACCESS_DENIED' }]);
  }

  // Non-native stream-json driver rewrites resized path without emitting native artifacts
  {
    using stream = await oarUploadImages('agy-stream-json', [largeUrl, smallUrl], env, root, policy);
    assert.equal(stream.artifacts.length, 0);
    assert.equal(stream.temporaryFiles.length, 1);
    assert.equal(stream.prompt(`see (${largeFile})`).text, `see (${stream.temporaryFiles[0]})`);
  }

  // Temporary WebP files were cleaned up on disposal; original files remain intact
  assert.deepEqual(
    fs.readdirSync(root).sort(),
    [path.basename(invalidFile), path.basename(largeFile), path.basename(oversizeFile), path.basename(smallFile)].sort(),
  );
});
