import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { RouteContext } from '../src/routes/context.ts';
import { handleStaticAndFallback } from '../src/routes/static-console.ts';
import { rawRequest, withStaticServer } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';

describe('static-console fail-fast when LEAF_CONSOLE_DIST_DIR is configured', () => {
  it('injects only a non-secret auth-mode hint for the first-party Console build', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-static-auth-hint-'));
    const html = '<!doctype html><html><head><!-- leaf:boot-auth --></head><body></body></html>';
    fs.writeFileSync(path.join(tmpRoot, 'index.html'), html, 'utf8');

    try {
      await withStaticServer(tmpRoot, async (baseUrl) => {
        const local = await fetch(`${baseUrl}/`);
        assert.equal(local.status, 200);
        const localBody = await local.text();
        assert.match(localBody, /window\.__LEAF_BOOT_AUTH__=\{"mode":"local"\}/);
        assert.doesNotMatch(localBody, /passphrase|token|secret/i);
      });
      await withStaticServer(tmpRoot, async (baseUrl) => {
        const protectedRes = await fetch(`${baseUrl}/`);
        assert.match(await protectedRes.text(), /window\.__LEAF_BOOT_AUTH__=\{"mode":"protected"\}/);
      }, { requireAuth: true });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('returns HTTP 503 CONSOLE_DIST_MISSING on GET / and SPA routes when consoleDistDir does not exist', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-static-missing-dir-'));
    const missingDir = path.join(tmpRoot, 'does-not-exist', 'dist');
    const expectedIndex = path.join(path.resolve(missingDir), 'index.html');

    try {
      await withStaticServer(missingDir, async (baseUrl) => {
        for (const route of ['/', '/issues/42', '/index.html']) {
          const res = await fetch(`${baseUrl}${route}`);
          assert.equal(res.status, 503, `Expected 503 for ${route}`);
          const body = (await res.json()) as {
            ok: boolean;
            code: string;
            error: string;
            path?: string;
          };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'CONSOLE_DIST_MISSING');
          assert.equal(
            body.error.includes(expectedIndex),
            false,
            `503 error must NOT leak host absolute path ${expectedIndex}, got: ${body.error}`,
          );
          assert.equal(body.path, undefined);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
          assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
        }
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('returns HTTP 503 CONSOLE_DIST_MISSING when consoleDistDir exists but lacks index.html', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-static-empty-dir-'));
    const expectedIndex = path.join(path.resolve(tmpRoot), 'index.html');

    try {
      await withStaticServer(tmpRoot, async (baseUrl) => {
        for (const route of ['/', '/agents', '/index.html']) {
          const res = await fetch(`${baseUrl}${route}`);
          assert.equal(res.status, 503, `Expected 503 for ${route}`);
          const body = (await res.json()) as {
            ok: boolean;
            code: string;
            error: string;
            path?: string;
          };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'CONSOLE_DIST_MISSING');
          assert.equal(
            body.error.includes(expectedIndex),
            false,
            `503 error must NOT leak host absolute path ${expectedIndex}, got: ${body.error}`,
          );
          assert.equal(body.path, undefined);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
          assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
        }
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('returns HTTP 200 with HTML when consoleDistDir contains index.html', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-static-valid-dir-'));
    const html =
      '<!doctype html><html><head><title>Console vNext</title></head><body><div id="root"></div><script type="module" src="/assets/main.js"></script></body></html>';
    fs.writeFileSync(path.join(tmpRoot, 'index.html'), html, 'utf8');

    try {
      await withStaticServer(tmpRoot, async (baseUrl) => {
        for (const route of ['/', '/issues/123']) {
          const res = await fetch(`${baseUrl}${route}`);
          assert.equal(res.status, 200, `Expected 200 for ${route}`);
          assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
          const csp = res.headers.get('content-security-policy') ?? '';
          const directives = new Set(csp.split('; '));
          for (const rule of [
            "default-src 'self'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline'",
            "base-uri 'self'", "form-action 'self'", "frame-ancestors 'self'", "object-src 'none'",
            "frame-src 'self' blob:", "font-src 'self' data:",
          ]) assert.ok(directives.has(rule), rule);
          assert.doesNotMatch(csp, /unsafe-eval/);
          assert.match(csp, /img-src 'self' data: blob:/);
          assert.match(csp, /media-src 'self' data: blob: https:/);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
          assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
          const body = await res.text();
          assert.equal(body, html);
          assert.ok(body.includes('<script'));
        }
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('returns HTTP 503 diagnostic HTML page on GET / when consoleDistDir is not built/configured (never blank 200 white screen)', async () => {
    for (const unconfigured of [null, '']) {
      await withStaticServer(unconfigured, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/`);
        assert.equal(res.status, 503);
        assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
        const body = await res.text();
        assert.ok(body.includes('npm run build:console'));
        assert.ok(body.includes('/healthz'));
        assert.equal(body.includes('<div id="root"></div>'), false);
        assert.ok(body.includes('Leaf Agent'));
        assert.equal(body.includes('Leaf Console'), false);
        assert.ok(body.includes('#F2F5F3') && body.includes('#141717') && body.includes('prefers-color-scheme: dark'));
        assert.ok(body.includes('viewBox="-360 18 850 982"'));

        const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
        assert.equal(manifestRes.status, 200);
        const manifest = (await manifestRes.json()) as { name?: string; short_name?: string; theme_color?: string; background_color?: string };
        assert.equal(manifest.name, 'Leaf Agent');
        assert.equal(manifest.short_name, 'Leaf');
        assert.equal(manifest.background_color, '#F2F5F3');
        assert.equal(manifest.theme_color, '#056957');
      });
    }
  });

  it('strictly returns HTTP 404 (never 200 index.html) for missing /assets/* chunks while keeping SPA fallback for app routes', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-static-assets-404-'));
    const assetsDir = path.join(tmpRoot, 'assets');
    fs.mkdirSync(assetsDir, { recursive: true });
    const html = '<!doctype html><html><body><div id="root"></div></body></html>';
    const jsBody = 'export const ok = true;\n';
    fs.writeFileSync(path.join(tmpRoot, 'index.html'), html, 'utf8');
    fs.writeFileSync(path.join(assetsDir, 'SettingsPage-CURRENT1.js'), jsBody, 'utf8');

    try {
      await withStaticServer(tmpRoot, async (baseUrl) => {
        // Existing hashed asset still serves 200 JS with immutable cache
        const okAsset = await fetch(`${baseUrl}/assets/SettingsPage-CURRENT1.js`);
        assert.equal(okAsset.status, 200);
        assert.match(okAsset.headers.get('content-type') ?? '', /^text\/javascript|application\/javascript/);
        assert.equal(okAsset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
        assert.equal(await okAsset.text(), jsBody);

        // Missing hashed JS chunk, extensionless path under /assets/, and /assets directory must strictly 404 (never 200 text/html)
        for (const missingPath of [
          '/assets/SettingsPage-CRrM7cl9.js',
          '/assets/SettingsPage-CRrM7cl9.css',
          '/assets/stale-no-ext',
          '/assets/',
          '/assets',
        ]) {
          const res = await fetch(`${baseUrl}${missingPath}`);
          assert.equal(res.status, 404, `Expected 404 for GET ${missingPath}, got ${res.status}`);
          assert.doesNotMatch(res.headers.get('content-type') ?? '', /^text\/html/);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          const body = (await res.json()) as { ok: boolean; code: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'ASSET_NOT_FOUND');

          const headRes = await fetch(`${baseUrl}${missingPath}`, { method: 'HEAD' });
          assert.equal(headRes.status, 404, `Expected 404 for HEAD ${missingPath}, got ${headRes.status}`);
          assert.doesNotMatch(headRes.headers.get('content-type') ?? '', /^text\/html/);
          assert.equal(headRes.headers.get('cache-control'), 'no-store');
        }

        // SPA routes outside /assets/ still fall back to index.html with 200
        const spaRes = await fetch(`${baseUrl}/settings`);
        assert.equal(spaRes.status, 200);
        assert.match(spaRes.headers.get('content-type') ?? '', /^text\/html/);
        assert.equal(await spaRes.text(), html);
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('serves static assets and artifact-libs with zero main-thread sync fs syscalls while enforcing live symlink & traversal 403 boundaries', async (t) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-static-i5192-async-'));
    const distDir = path.join(tmpRoot, 'dist');
    const assetsDir = path.join(distDir, 'assets');
    const subDir = path.join(distDir, 'sub');
    const outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const html = '<!doctype html><html><body><div id="root"></div></body></html>';
    const jsBody = `export const bundle = ${JSON.stringify('i5192-async-static-asset '.repeat(120))};\n`;
    const subHtml = '<!doctype html><html><body>sub</body></html>';
    const secretFile = path.join(outsideDir, 'secret.js');
    fs.writeFileSync(path.join(distDir, 'index.html'), html, 'utf8');
    fs.writeFileSync(path.join(assetsDir, 'index-I5192A.js'), jsBody, 'utf8');
    fs.writeFileSync(path.join(assetsDir, 'live-swap.js'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(subDir, 'index.html'), subHtml, 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'index.html'), '<html>OUTSIDE</html>', 'utf8');
    fs.writeFileSync(secretFile, 'export const secret = "LEAK";\n', 'utf8');
    fs.symlinkSync(secretFile, path.join(assetsDir, 'escape.js'));
    fs.symlinkSync(outsideDir, path.join(distDir, 'escape-dir'));

    let syncCalls = 0;
    const origRealpathSync = fs.realpathSync;
    const origStatSync = fs.statSync;
    const origReadFileSync = fs.readFileSync;
    t.mock.method(fs, 'realpathSync', ((...args: Parameters<typeof fs.realpathSync>) => {
      syncCalls += 1;
      return origRealpathSync(...args);
    }) as typeof fs.realpathSync);
    t.mock.method(fs, 'statSync', ((...args: Parameters<typeof fs.statSync>) => {
      syncCalls += 1;
      return origStatSync(...args);
    }) as typeof fs.statSync);
    t.mock.method(fs, 'readFileSync', ((...args: Parameters<typeof fs.readFileSync>) => {
      syncCalls += 1;
      return origReadFileSync(...args);
    }) as typeof fs.readFileSync);

    try {
      await withStaticServer(distDir, async (baseUrl) => {
        syncCalls = 0;

        // Cold concurrent burst + SPA fallback + subdir index + bundled artifact-lib
        const [rRoot, rSpa, rSub, rAsset1, rAsset2, rLib] = await Promise.all([
          fetch(`${baseUrl}/`),
          fetch(`${baseUrl}/issues/5192`),
          fetch(`${baseUrl}/sub`),
          fetch(`${baseUrl}/assets/index-I5192A.js`),
          fetch(`${baseUrl}/assets/index-I5192A.js`),
          fetch(`${baseUrl}/artifact-libs/chart.umd.js`),
        ]);
        assert.equal(rRoot.status, 200);
        assert.equal(await rRoot.text(), html);
        assert.equal(rSpa.status, 200);
        assert.equal(await rSpa.text(), html);
        assert.equal(rSub.status, 200);
        assert.equal(await rSub.text(), subHtml);
        assert.equal(rAsset1.status, 200);
        assert.equal(await rAsset1.text(), jsBody);
        assert.equal(rAsset2.status, 200);
        assert.equal(await rAsset2.text(), jsBody);
        assert.equal(rLib.status, 200);
        await rLib.arrayBuffer();

        // Warm cache hit + 304 revalidation
        const etag = rAsset1.headers.get('etag');
        assert.ok(etag);
        const r304 = await fetch(`${baseUrl}/assets/index-I5192A.js`, {
          headers: { 'If-None-Match': etag },
        });
        assert.equal(r304.status, 304);

        // Security boundaries: traversal + escaping symlinks must return 403 FORBIDDEN
        for (const bad of [
          '/%2e%2e%2foutside%2fsecret.js',
          '/assets/%2e%2e%2f%2e%2e%2foutside%2fsecret.js',
          '/assets/escape.js',
          '/escape-dir',
          '/escape-dir/secret.js',
        ]) {
          const res = await fetch(`${baseUrl}${bad}`);
          assert.equal(res.status, 403, `Expected 403 for ${bad}`);
        }

        // Live swap: valid asset replaced on disk with an escaping symlink must immediately 403 (zero stale bypass)
        const okLive = await fetch(`${baseUrl}/assets/live-swap.js`);
        assert.equal(okLive.status, 200);
        assert.equal(await okLive.text(), 'export const v = 1;\n');

        await fs.promises.unlink(path.join(assetsDir, 'live-swap.js'));
        await fs.promises.symlink(secretFile, path.join(assetsDir, 'live-swap.js'));

        const swappedLive = await fetch(`${baseUrl}/assets/live-swap.js`);
        assert.equal(swappedLive.status, 403);

        assert.equal(
          syncCalls,
          0,
          `Expected 0 synchronous fs.realpathSync/statSync/readFileSync calls on static request path, got ${syncCalls}`,
        );
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('Console SPA dotted route fallback on real GatewayServer', () => {
  it('serves SPA index.html on direct GET and HEAD for dotted /deliverables/*, /conversations/*, /chat/*, and /issue/* routes', async (t) => {
    const html =
      '<!doctype html><html><head><title>Leaf Console I5400</title></head><body><div id="root"></div><script type="module" src="/assets/main-I5400.js"></script></body></html>';
    const jsBody = 'export const app = "leaf-console";\n';
    const svgBody = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';

    const stack = await startGatewayStack({
      prefix: 'leaf-i5400-spa-',
      gatewayOptions: ({ dir }) => {
        const distDir = path.join(dir, 'console-dist');
        const assetsDir = path.join(distDir, 'assets');
        fs.mkdirSync(assetsDir, { recursive: true });
        fs.writeFileSync(path.join(distDir, 'index.html'), html, 'utf8');
        fs.writeFileSync(path.join(distDir, 'favicon.svg'), svgBody, 'utf8');
        fs.writeFileSync(path.join(assetsDir, 'main-I5400.js'), jsBody, 'utf8');
        return { consoleDistDir: distDir };
      },
    });
    t.after(stack.cleanup);

    const spaRoutes = [
      '/deliverables/I1001/report.html',
      '/deliverables/I1001/notes.md',
      '/deliverables/I1001/patch.diff',
      '/deliverables/I1001/nested/v1.2/diagram.svg',
      '/deliverables/report.html',
      '/deliverables/I1001/%E6%8A%A5%E5%91%8A.html',
      '/deliverables/I1001/report.html?ref=deliverables/I1002/b.html',
      '/conversations/worker.v2',
      '/conversations/worker.v2?issue=I1001',
      '/conversations/del-agy.2026:1',
      '/chat/worker.v2',
      '/chat/del-agy.2026:1',
      '/issue/I1001',
      '/issues/I1001',
    ];

    for (const route of spaRoutes) {
      const getRes = await fetch(`${stack.baseUrl}${route}`);
      assert.equal(getRes.status, 200, `Expected 200 for GET ${route}, got ${getRes.status}`);
      assert.match(getRes.headers.get('content-type') ?? '', /^text\/html/);
      assert.equal(getRes.headers.get('cache-control'), 'no-cache');
      assert.equal(getRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(getRes.headers.get('x-frame-options'), 'SAMEORIGIN');
      assert.equal(getRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
      const csp = getRes.headers.get('content-security-policy');
      assert.match(csp ?? '', /default-src 'self'/);
      assert.equal(await getRes.text(), html, `Expected index.html body for GET ${route}`);

      const headRes = await fetch(`${stack.baseUrl}${route}`, { method: 'HEAD' });
      assert.equal(headRes.status, 200, `Expected 200 for HEAD ${route}, got ${headRes.status}`);
      assert.match(headRes.headers.get('content-type') ?? '', /^text\/html/);
      assert.equal(headRes.headers.get('cache-control'), 'no-cache');
      assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(headRes.headers.get('x-frame-options'), 'SAMEORIGIN');
      assert.equal(headRes.headers.get('content-security-policy'), csp);
      assert.equal(await headRes.text(), '');
    }

    // Existing static bundle assets still serve normally with proper MIME and cache headers
    const assetRes = await fetch(`${stack.baseUrl}/assets/main-I5400.js`);
    assert.equal(assetRes.status, 200);
    assert.match(assetRes.headers.get('content-type') ?? '', /^text\/javascript|application\/javascript/);
    assert.equal(assetRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(await assetRes.text(), jsBody);

    const faviconRes = await fetch(`${stack.baseUrl}/favicon.svg`);
    assert.equal(faviconRes.status, 200);
    assert.match(faviconRes.headers.get('content-type') ?? '', /^image\/svg\+xml/);
    assert.equal(await faviconRes.text(), svgBody);

    // Non-GET/HEAD requests on SPA paths do not return index.html
    const postRes = await fetch(`${stack.baseUrl}/deliverables/I1001/report.html`, { method: 'POST' });
    assert.equal(postRes.status, 404);
    assert.doesNotMatch(postRes.headers.get('content-type') ?? '', /^text\/html/);
  });

  it('strictly returns 404 (never text/html) for missing assets, non-SPA dotted paths, and /api/deliverables/*', async (t) => {
    const html = '<!doctype html><html><body><div id="root"></div></body></html>';

    const stack = await startGatewayStack({
      prefix: 'leaf-i5400-404-',
      createWorkDir: true,
      gatewayOptions: ({ dir }) => {
        const distDir = path.join(dir, 'console-dist');
        fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
        fs.writeFileSync(path.join(distDir, 'index.html'), html, 'utf8');
        return { consoleDistDir: distDir };
      },
    });
    t.after(stack.cleanup);

    // Missing /assets/* must return 404 ASSET_NOT_FOUND with no-store on GET and HEAD
    for (const missingAsset of [
      '/assets/nonexistent.js',
      '/assets/nonexistent.css',
      '/assets/nonexistent.js.map',
    ]) {
      const getRes = await fetch(`${stack.baseUrl}${missingAsset}`);
      assert.equal(getRes.status, 404, `Expected 404 for GET ${missingAsset}`);
      assert.doesNotMatch(getRes.headers.get('content-type') ?? '', /^text\/html/);
      assert.equal(getRes.headers.get('cache-control'), 'no-store');
      const body = (await getRes.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'ASSET_NOT_FOUND');

      const headRes = await fetch(`${stack.baseUrl}${missingAsset}`, { method: 'HEAD' });
      assert.equal(headRes.status, 404, `Expected 404 for HEAD ${missingAsset}`);
      assert.doesNotMatch(headRes.headers.get('content-type') ?? '', /^text\/html/);
      assert.equal(headRes.headers.get('cache-control'), 'no-store');
    }

    // Missing non-SPA assets and malformed nested paths under SPA prefixes must still 404 (never text/html)
    for (const missingPath of [
      '/favicon.ico',
      '/favicon.png',
      '/missing-bundle.js',
      '/missing-style.css',
      '/missing-source.js.map',
      '/static/chunk.js',
      '/conversations/worker.v2/chunk.js',
      '/chat/worker.v2/style.css',
      '/issue/nonexistent.js',
      '/issues/nonexistent.css',
    ]) {
      const getRes = await fetch(`${stack.baseUrl}${missingPath}`);
      assert.equal(getRes.status, 404, `Expected 404 for GET ${missingPath}, got ${getRes.status}`);
      assert.doesNotMatch(getRes.headers.get('content-type') ?? '', /^text\/html/);
      const body = (await getRes.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'NOT_FOUND');

      const headRes = await fetch(`${stack.baseUrl}${missingPath}`, { method: 'HEAD' });
      assert.equal(headRes.status, 404, `Expected 404 for HEAD ${missingPath}, got ${headRes.status}`);
      assert.doesNotMatch(headRes.headers.get('content-type') ?? '', /^text\/html/);
    }

    // /api/deliverables/* must never fall back to SPA index.html
    for (const apiPath of [
      '/api/deliverables/I1001/sub/report.html',
      '/api/deliverables/deliverables%2FI1001%2Freport.html/1/raw',
      '/api/deliverables/deliverables%2FI1001%2Freport.html/1',
    ]) {
      const getRes = await fetch(`${stack.baseUrl}${apiPath}`);
      assert.equal(getRes.status, 404, `Expected 404 for GET ${apiPath}, got ${getRes.status}`);
      assert.doesNotMatch(getRes.headers.get('content-type') ?? '', /^text\/html/);
      const body = (await getRes.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, false);
      assert.ok(body.code);

      const headRes = await fetch(`${stack.baseUrl}${apiPath}`, { method: 'HEAD' });
      assert.equal(headRes.status, 404, `Expected 404 for HEAD ${apiPath}, got ${headRes.status}`);
      assert.doesNotMatch(headRes.headers.get('content-type') ?? '', /^text\/html/);
    }
  });

  it('keeps path traversal, null-byte, backslash, dot-segment, and symlink escape checks fail-closed', async (t) => {
    const html = '<!doctype html><html><body><div id="root"></div></body></html>';

    const stack = await startGatewayStack({
      prefix: 'leaf-i5400-sec-',
      gatewayOptions: ({ dir }) => {
        const distDir = path.join(dir, 'console-dist');
        const outsideDir = path.join(dir, 'outside');
        fs.mkdirSync(path.join(distDir, 'deliverables', 'I1001'), { recursive: true });
        fs.mkdirSync(outsideDir, { recursive: true });
        fs.writeFileSync(path.join(distDir, 'index.html'), html, 'utf8');
        const secretFile = path.join(outsideDir, 'secret.txt');
        fs.writeFileSync(secretFile, 'TOP_SECRET_OUTSIDE', 'utf8');
        fs.symlinkSync(secretFile, path.join(distDir, 'deliverables', 'I1001', 'escape.html'));
        return { consoleDistDir: distDir };
      },
    });
    t.after(stack.cleanup);

    // Raw HTTP requests preserve encoded traversal / null-byte / backslash payloads verbatim
    for (const forbiddenPath of [
      '/%2e%2e%2foutside%2fsecret.txt',
      '/deliverables/..%2f..%2foutside%2fsecret.txt',
      '/deliverables/I1001/%2e%2e%2fsecret.txt',
      '/deliverables/I1001/report.html%00.js',
      '/conversations/%2e%2e%2fsecret.txt',
      '/conversations/worker.v2%00',
      '/chat/%2e%2e%2fsecret.txt',
      '/chat/worker.v2%00.html',
      '/deliverables/I1001/..%5csecret.html',
      '/conversations/worker%5cv2',
      '/deliverables/I1001/escape.html',
    ]) {
      const res = await rawRequest(`${stack.baseUrl}${forbiddenPath}`);
      assert.equal(res.status, 403, `Expected 403 FORBIDDEN for ${forbiddenPath}, got ${res.status}`);
      assert.equal(res.body.toString('utf8').includes('TOP_SECRET_OUTSIDE'), false);
      const parsed = JSON.parse(res.body.toString('utf8')) as { ok: boolean; code: string };
      assert.equal(parsed.ok, false);
      assert.equal(parsed.code, 'FORBIDDEN');
    }

    // URL-normalized traversal and encoded dot segments must never leak or trigger SPA fallback
    for (const blockedPath of [
      '/deliverables/%2e%2e/%2e%2e/outside/secret.txt',
      '/conversations/%2e%2f',
      '/deliverables/I1001/%2e%2freport.html',
    ]) {
      const res = await rawRequest(`${stack.baseUrl}${blockedPath}`);
      assert.equal(res.status, 404, `Expected 404 for ${blockedPath}, got ${res.status}`);
      assert.equal(res.body.toString('utf8').includes('TOP_SECRET_OUTSIDE'), false);
      assert.doesNotMatch(String(res.headers['content-type'] ?? ''), /^text\/html/);
    }
  });

  it('fails fast with 503 CONSOLE_DIST_MISSING on dotted SPA routes when consoleDistDir lacks index.html', async (t) => {
    const stack = await startGatewayStack({
      prefix: 'leaf-i5400-missing-dist-',
      gatewayOptions: ({ dir }) => {
        const emptyDistDir = path.join(dir, 'empty-dist');
        fs.mkdirSync(emptyDistDir, { recursive: true });
        return { consoleDistDir: emptyDistDir };
      },
    });
    t.after(stack.cleanup);

    for (const route of [
      '/deliverables/I1001/report.html',
      '/conversations/worker.v2',
      '/chat/worker.v2',
    ]) {
      const res = await fetch(`${stack.baseUrl}${route}`);
      assert.equal(res.status, 503, `Expected 503 for ${route}, got ${res.status}`);
      const body = (await res.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'CONSOLE_DIST_MISSING');
    }

    // Missing assets still return 404 ASSET_NOT_FOUND even when index.html is missing
    const assetRes = await fetch(`${stack.baseUrl}/assets/nonexistent.js`);
    assert.equal(assetRes.status, 404);
    const assetBody = (await assetRes.json()) as { ok: boolean; code: string };
    assert.equal(assetBody.code, 'ASSET_NOT_FOUND');
  });

  it('bypasses workspace discovery SQLite and sync fs syscalls on static Console assets while keeping deliverable routes strictly scoped', async (t) => {
    const html = '<!doctype html><html><body><div id="root"></div></body></html>';
    const jsBody = 'export const chunk = "console-asset";\n';
    const cssBody = 'body { margin: 0; }\n';
    const svgBody = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
    let workFilePath = '';
    let projectDir = '';
    let projectFilePath = '';
    let outsideFilePath = '';
    projectDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-static-discovery-proj-')));
    t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));

    const stack = await startGatewayStack({
      prefix: 'leaf-static-zero-ws-',
      createWorkDir: true,
      seed: (db, paths) => {
        const now = Date.now();
        const outsideDir = path.join(paths.dir, 'outside-scope');
        fs.mkdirSync(outsideDir, { recursive: true });
        workFilePath = path.join(paths.workDir, 'deliverables', 'report.txt');
        fs.mkdirSync(path.dirname(workFilePath), { recursive: true });
        fs.writeFileSync(workFilePath, 'WORK_SCOPE_OK', 'utf8');
        projectFilePath = path.join(projectDir, 'notes.txt');
        fs.writeFileSync(projectFilePath, 'DISCOVERY_SCOPE_OK', 'utf8');
        outsideFilePath = path.join(outsideDir, 'secret.txt');
        fs.writeFileSync(outsideFilePath, 'OUTSIDE_SCOPE_DENIED', 'utf8');

        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, work_dir, budget_cents, spent_cents, updated_at)
             VALUES ('agent1', 'root', 'Master', 'idle', ?, -1, 0, ?)`,
          )
          .run(paths.workDir, now);
        db.raw
          .prepare(`INSERT OR REPLACE INTO kernel_meta (key, val, updated_at) VALUES ('discoveryProjects', ?, ?)`)
          .run(
            JSON.stringify({
              actorId: 'agent1',
              workspace: paths.workDir,
              id: '00000000-0000-0000-0000-000000000001',
              seq: 1,
              roots: [projectDir],
              selected: projectDir,
            }),
            now,
          );
      },
      gatewayOptions: ({ dir, workDir }) => {
        const distDir = path.join(dir, 'console-dist');
        const assetsDir = path.join(distDir, 'assets');
        fs.mkdirSync(assetsDir, { recursive: true });
        fs.writeFileSync(path.join(distDir, 'index.html'), html, 'utf8');
        fs.writeFileSync(path.join(distDir, 'favicon.svg'), svgBody, 'utf8');
        fs.writeFileSync(path.join(assetsDir, 'index-ABC123.js'), jsBody, 'utf8');
        fs.writeFileSync(path.join(assetsDir, 'index-ABC123.css'), cssBody, 'utf8');
        return { consoleDistDir: distDir, workFileRoots: [workDir] };
      },
    });
    t.after(stack.cleanup);

    let dbPrepareCalls = 0;
    let realpathSyncCalls = 0;
    let lstatSyncCalls = 0;
    const origPrepare = stack.gateway.store.db.prepare.bind(stack.gateway.store.db);
    const origRealpathSync = fs.realpathSync;
    const origLstatSync = fs.lstatSync;

    t.mock.method(stack.gateway.store.db, 'prepare', ((sql: string) => {
      dbPrepareCalls += 1;
      return origPrepare(sql);
    }) as typeof stack.gateway.store.db.prepare);
    t.mock.method(fs, 'realpathSync', ((...args: Parameters<typeof fs.realpathSync>) => {
      realpathSyncCalls += 1;
      return origRealpathSync(...args);
    }) as typeof fs.realpathSync);
    t.mock.method(fs, 'lstatSync', ((...args: Parameters<typeof fs.lstatSync>) => {
      lstatSyncCalls += 1;
      return origLstatSync(...args);
    }) as typeof fs.lstatSync);

    // Cold burst of static Console UI assets, bundled libs, manifest, and SPA routes
    const staticResponses = await Promise.all([
      fetch(`${stack.baseUrl}/`),
      fetch(`${stack.baseUrl}/assets/index-ABC123.js`),
      fetch(`${stack.baseUrl}/assets/index-ABC123.css`),
      fetch(`${stack.baseUrl}/favicon.svg`),
      fetch(`${stack.baseUrl}/manifest.webmanifest`),
      fetch(`${stack.baseUrl}/artifact-libs/chart.umd.js`),
      fetch(`${stack.baseUrl}/issues/I42`),
    ]);
    for (const res of staticResponses) {
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
      assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
      await res.arrayBuffer();
    }
    assert.equal(staticResponses[1]!.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(staticResponses[2]!.headers.get('cache-control'), 'public, max-age=31536000, immutable');

    assert.equal(dbPrepareCalls, 0, `Static Console GETs must execute 0 SQLite queries, observed ${dbPrepareCalls}`);
    assert.equal(realpathSyncCalls, 0, `Static Console GETs must execute 0 fs.realpathSync calls, observed ${realpathSyncCalls}`);
    assert.equal(lstatSyncCalls, 0, `Static Console GETs must execute 0 fs.lstatSync calls, observed ${lstatSyncCalls}`);

    // Real deliverable routes still resolve workspace + active discovery project roots and enforce scope boundaries
    const workRes = await fetch(`${stack.baseUrl}/api/deliverables/${encodeURIComponent(workFilePath)}/1/raw`);
    assert.equal(workRes.status, 200);
    assert.equal(await workRes.text(), 'WORK_SCOPE_OK');
    assert.equal(workRes.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(dbPrepareCalls > 0, 'Deliverable route must still consult discoveryProjects workspace resolution');

    const projRes = await fetch(`${stack.baseUrl}/api/deliverables/${encodeURIComponent(projectFilePath)}/1/raw`);
    assert.equal(projRes.status, 200);
    assert.equal(await projRes.text(), 'DISCOVERY_SCOPE_OK');

    const outsideRes = await fetch(`${stack.baseUrl}/api/deliverables/${encodeURIComponent(outsideFilePath)}/1/raw`);
    assert.equal(outsideRes.status, 403);
    assert.equal((await outsideRes.text()).includes('OUTSIDE_SCOPE_DENIED'), false);
  });
});
