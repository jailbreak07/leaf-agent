import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import {
  STATIC_MIME_TYPES,
  StaticAssetCache,
  createCompressedPayload,
  isCompressibleExtension,
  recordResponseStage,
  resolveLeafRuntimeRoot,
  sendCompressedPayloadAsync,
} from '../../../platform/src/index.ts';
import { sendError, sendJson } from '../auth.ts';
import type { RouteRequest } from './context.ts';

const GATEWAY_ARTIFACT_LIBS_DIR = path.join(
  resolveLeafRuntimeRoot(import.meta.url, '../../../..'),
  'packages',
  'gateway',
  'assets',
);

/** Allowlisted same-origin offline libraries hosted for sandboxed HTML artifacts (zero external network). */
const BUNDLED_ARTIFACT_LIBS: Readonly<Record<string, string>> = {
  '/artifact-libs/chart.umd.js': path.join(GATEWAY_ARTIFACT_LIBS_DIR, 'chart.umd.js'),
};

const staticAssetCache = new StaticAssetCache({
  maxEntries: 128,
  maxTotalBytes: 16 * 1024 * 1024,
});

function injectConsoleBootAuthHint(raw: Buffer, requireAuth: boolean): Buffer {
  const mode = requireAuth ? 'protected' : 'local';
  const script = `<script>window.__LEAF_BOOT_AUTH__=${JSON.stringify({ mode })};</script>`;
  const html = raw.toString('utf8');
  // Only mutate the first-party Console build. Custom static directories keep
  // their bytes and cache validators untouched unless they opt into this
  // explicit marker.
  if (!html.includes('<!-- leaf:boot-auth -->')) return raw;
  return Buffer.from(html.replace('<!-- leaf:boot-auth -->', `${script}<!-- leaf:boot-auth -->`), 'utf8');
}

const inFlightRealpaths = new Map<string, Promise<string | null>>();

function resolveRealpathAsync(targetPath: string): Promise<string | null> {
  const existing = inFlightRealpaths.get(targetPath);
  if (existing) return existing;
  const pending = fs.promises
    .realpath(targetPath)
    .catch(() => null)
    .finally(() => {
      inFlightRealpaths.delete(targetPath);
    });
  inFlightRealpaths.set(targetPath, pending);
  return pending;
}

async function statAnyAsync(targetPath: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.stat(targetPath);
  } catch {
    return null;
  }
}

async function statFileAsync(targetPath: string): Promise<fs.Stats | null> {
  const st = await statAnyAsync(targetPath);
  return st?.isFile() ? st : null;
}

const STATIC_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  // srcdoc inherits this policy. The early theme script, the frame bridge and
  // interactive artifacts need inline scripts. Frames also apply their own,
  // stricter CSP before any author content (including connect-src 'none').
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https: http://127.0.0.1:* http://localhost:*",
    "font-src 'self' data:",
    "media-src 'self' data: blob: https: http://127.0.0.1:* http://localhost:*",
    "connect-src 'self' tauri: ipc: http://ipc.localhost http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*",
    "frame-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

function applyStaticSecurityHeaders(res: ServerResponse): void {
  for (const [k, v] of Object.entries(STATIC_SECURITY_HEADERS)) {
    res.setHeader(k, v);
  }
}

const CONSOLE_ISSUE_ID_RE = /^I\d+$/;
const CONSOLE_ACTOR_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

/**
 * Matches known Console SPA routes whose dynamic path segments may legitimately contain dots,
 * aligned with `apps/console/src/core/state/app-route.ts` (`parseAppLocation`).
 */
function isConsoleSpaDottedRoute(pathname: string): boolean {
  const rawSegs = pathname.split('/').filter(Boolean);
  if (rawSegs.length < 2) return false;
  const head = rawSegs[0];

  if (head === 'deliverables') {
    for (const rawSeg of rawSegs.slice(1)) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(rawSeg);
      } catch {
        return false;
      }
      if (!decoded || decoded.includes('\0') || decoded.includes('\\')) return false;
      const parts = decoded.split('/');
      if (parts.some((p) => !p || p === '.' || p === '..')) return false;
    }
    return true;
  }

  if (rawSegs.length !== 2) return false;
  let second: string;
  try {
    second = decodeURIComponent(rawSegs[1]!);
  } catch {
    return false;
  }
  if (!second || second === '.' || second === '..') return false;

  if (head === 'conversations' || head === 'chat') {
    return CONSOLE_ACTOR_ID_RE.test(second);
  }
  if (head === 'issue' || head === 'issues') {
    return CONSOLE_ISSUE_ID_RE.test(second);
  }
  return false;
}

function sendConsoleDistMissing(res: ServerResponse): true {
  applyStaticSecurityHeaders(res);
  sendError(res, 503, 'CONSOLE_DIST_MISSING', 'Configured console dist index.html not found');
  return true;
}

async function tryServeConsoleStatic(
  distDir: string,
  req: IncomingMessage,
  method: string,
  pathname: string,
  res: ServerResponse,
  requireAuth: boolean,
): Promise<boolean> {
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (pathname.startsWith('/api/') || pathname === '/api' || pathname === '/healthz') {
    return false;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    return false;
  }

  // Fail closed on null bytes, backslashes, or dot-dot traversal segments
  if (
    decodedPath.includes('\0') ||
    decodedPath.includes('\\') ||
    decodedPath.split('/').includes('..')
  ) {
    sendError(res, 403, 'FORBIDDEN', 'Invalid static asset path');
    return true;
  }

  const rootResolved = path.resolve(distDir);
  const relPath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const candidate = path.resolve(rootResolved, relPath);
  const indexFile = path.join(rootResolved, 'index.html');
  const isAssetPath =
    decodedPath === '/assets' ||
    decodedPath.startsWith('/assets/') ||
    relPath === 'assets' ||
    relPath.startsWith('assets/');
  const hasDotSegment = decodedPath.split('/').includes('.');
  const allowSpaFallback =
    !isAssetPath &&
    !hasDotSegment &&
    (path.extname(relPath) === '' || isConsoleSpaDottedRoute(pathname));
  const isSpaOrIndex =
    !isAssetPath && (decodedPath === '/' || relPath === 'index.html' || allowSpaFallback);

  // Prevent path traversal outside consoleDistDir
  if (candidate !== rootResolved && !candidate.startsWith(`${rootResolved}${path.sep}`)) {
    sendError(res, 403, 'FORBIDDEN', 'Invalid static asset path');
    return true;
  }

  const [rootReal, candidateStat] = await Promise.all([
    resolveRealpathAsync(distDir),
    statAnyAsync(candidate),
  ]);
  if (!rootReal) {
    return isSpaOrIndex ? sendConsoleDistMissing(res) : false;
  }

  let fileToServe: string | null = null;
  let fileStat: fs.Stats | null = null;
  if (candidateStat?.isFile()) {
    fileToServe = candidate;
    fileStat = candidateStat;
  } else if (candidateStat?.isDirectory()) {
    const idx = path.join(candidate, 'index.html');
    const idxSt = await statFileAsync(idx);
    if (idxSt) {
      fileToServe = idx;
      fileStat = idxSt;
    }
  }

  // SPA fallback for client-side routes (extensionless paths or known dotted Console SPA routes; never under /assets/*)
  if (!fileToServe && allowSpaFallback) {
    const idxSt = candidate === indexFile ? null : await statFileAsync(indexFile);
    if (idxSt) {
      fileToServe = indexFile;
      fileStat = idxSt;
    }
  }

  if (!fileToServe) {
    return isSpaOrIndex ? sendConsoleDistMissing(res) : false;
  }

  const realFileToServe = await resolveRealpathAsync(fileToServe);
  if (!realFileToServe) {
    return false;
  }

  if (realFileToServe !== rootReal && !realFileToServe.startsWith(`${rootReal}${path.sep}`)) {
    sendError(res, 403, 'FORBIDDEN', 'Invalid static asset path');
    return true;
  }

  const ext = path.extname(realFileToServe).toLowerCase();
  const contentType = STATIC_MIME_TYPES[ext] ?? 'application/octet-stream';
  const isHashedAsset =
    realFileToServe.startsWith(path.join(rootReal, 'assets') + path.sep);
  const cacheControl =
    ext === '.html'
      ? 'no-cache'
      : isHashedAsset
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=300';

  const cachedPayload = await staticAssetCache.getOrLoadAsync(realFileToServe, fileStat ?? undefined);
  // The hint is intentionally limited to the auth mode. Never serialize a
  // passphrase, token, session cookie, or any other credential into HTML.
  const payload = ext === '.html' && realFileToServe === path.join(rootReal, 'index.html')
    ? createCompressedPayload(injectConsoleBootAuthHint(cachedPayload.raw, requireAuth))
    : cachedPayload;
  applyStaticSecurityHeaders(res);
  await sendCompressedPayloadAsync(req, res, payload, {
    contentType,
    cacheControl,
    method,
    compressible: isCompressibleExtension(ext),
    onCompressed: (ms) => recordResponseStage(res, 'compressMs', ms),
  });
  return true;
}

const CANONICAL_LEAF_MARK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-360 18 850 982" aria-hidden="true"><path fill="currentColor" d="M0 1000L0 260L0 257.2L0.1 254.4L0.2 251.6L0.4 248.8L0.6 246.1L0.9 243.3L1.2 240.5L1.6 237.7L2 235L2.4 232.2L2.9 229.5L3.5 226.7L4.1 224L4.8 221.3L5.5 218.6L6.2 215.9L7 213.2L7.8 210.6L8.7 207.9L9.6 205.3L10.6 202.7L11.7 200.1L12.7 197.5L13.8 194.9L15 192.4L16.2 189.9L17.4 187.4L18.7 184.9L20.1 182.4L21.4 180L22.9 177.6L24.3 175.2L25.8 172.9L27.4 170.5L28.9 168.2L30.6 166L32.2 163.7L33.9 161.5L35.7 159.3L37.4 157.2L39.2 155L41.1 152.9L43 150.9L44.9 148.9L46.9 146.9L48.9 144.9L50.9 143L52.9 141.1L55 139.2L57.2 137.4L59.3 135.7L61.5 133.9L63.7 132.2L66 130.6L68.2 128.9L70.5 127.4L72.9 125.8L75.2 124.3L77.6 122.9L80 121.4L82.4 120.1L84.9 118.7L87.4 117.4L89.9 116.2L92.4 115L94.9 113.8L97.5 112.7L100.1 111.7L102.7 110.6L105.3 109.6L107.9 108.7L110.6 107.8L113.2 107L115.9 106.2L118.6 105.5L121.3 104.8L124 104.1L126.7 103.5L129.5 102.9L132.2 102.4L135 102L137.7 101.6L140.5 101.2L143.3 100.9L146.1 100.6L148.8 100.4L151.6 100.2L154.4 100.1L157.2 100L160 100L162.8 100L165.5 100L168.2 100L171 99.9L173.8 99.9L176.5 99.9L179.2 99.8L182 99.7L184.8 99.7L187.5 99.6L190.2 99.5L193 99.4L195.8 99.3L198.5 99.2L201.2 99.1L204 99L206.8 98.8L209.5 98.7L212.2 98.5L215 98.4L217.8 98.2L220.5 98L223.2 97.8L226 97.6L228.8 97.4L231.5 97.2L234.2 96.9L237 96.7L239.8 96.4L242.5 96.2L245.2 95.9L248 95.6L250.8 95.3L253.5 95L256.2 94.7L259 94.3L261.8 94L264.5 93.7L267.2 93.3L270 92.9L272.8 92.5L275.5 92.1L278.2 91.7L281 91.3L283.8 90.9L286.5 90.4L289.2 90L292 89.5L294.8 89L297.5 88.5L300.2 88L303 87.5L305.8 87L308.5 86.4L311.2 85.9L314 85.3L316.8 84.7L319.5 84.1L322.2 83.5L325 82.9L327.8 82.3L330.5 81.6L333.2 81L336 80.3L338.8 79.6L341.5 78.9L344.2 78.2L347 77.5L349.8 76.7L352.5 76L355.2 75.2L358 74.4L360.8 73.6L363.5 72.8L366.2 72L369 71.1L371.8 70.3L374.5 69.4L377.2 68.5L380 67.6L382.8 66.7L385.5 65.8L388.2 64.8L391 63.8L393.8 62.9L396.5 61.9L399.2 60.9L402 59.8L404.8 58.8L407.5 57.7L410.2 56.7L413 55.6L415.8 54.5L418.5 53.3L421.2 52.2L424 51L426.8 49.9L429.5 48.7L432.2 47.5L435 46.2L437.8 45L440.5 43.7L443.2 42.5L446 41.2L448.8 39.8L451.5 38.5L454.2 37.2L457 35.8L459.8 34.4L462.5 33L465.2 31.6L468 30.2L470.8 28.7L473.5 27.2L476.2 25.8L479 24.2L481.8 22.7L484.5 21.2L487.2 19.6L490 18L487.2 26.2L484.5 34.2L481.8 42.1L479 49.7L476.2 57.2L473.5 64.5L470.8 71.6L468 78.6L465.2 85.4L462.5 92L459.8 98.4L457 104.7L454.2 110.8L451.5 116.8L448.8 122.6L446 128.3L443.2 133.8L440.5 139.1L437.8 144.3L435 149.3L432.2 154.2L429.5 159L426.8 163.6L424 168.1L421.2 172.4L418.5 176.6L415.8 180.7L413 184.6L410.2 188.4L407.5 192.1L404.8 195.6L402 199L399.2 202.3L396.5 205.5L393.8 208.5L391 211.5L388.2 214.3L385.5 217L382.8 219.6L380 222.1L377.2 224.4L374.5 226.7L371.8 228.9L369 230.9L366.2 232.9L363.5 234.8L360.8 236.5L358 238.2L355.2 239.8L352.5 241.3L349.8 242.7L347 244L344.2 245.2L341.5 246.4L338.8 247.5L336 248.5L333.2 249.4L330.5 250.2L327.8 251L325 251.7L322.2 252.3L319.5 252.9L316.8 253.3L314 253.8L311.2 254.1L308.5 254.5L305.8 254.7L303 254.9L300.2 255.1L297.5 255.1L294.8 255.2L292 255.2L289.2 255.1L286.5 255L283.8 254.9L281 254.7L278.2 254.5L275.5 254.2L272.8 254L270 253.6L267.2 253.3L264.5 252.9L261.8 252.5L259 252.1L256.2 251.6L253.5 251.2L250.8 250.7L248 250.2L245.2 249.6L242.5 249.1L239.8 248.6L237 248L234.2 247.4L231.5 246.9L228.8 246.3L226 245.7L223.2 245.2L220.5 244.6L217.8 244L215 243.5L212.2 242.9L209.5 242.4L206.8 241.9L204 241.3L201.2 240.8L198.5 240.4L195.8 239.9L193 239.5L190.2 239.1L187.5 238.7L184.8 238.3L182 238L179.2 237.7L176.5 237.4L173.8 237.2L171 237L168.2 236.8L165.5 236.7L162.8 236.7L160 236.6L159.6 236.6L159.2 236.7L158.8 236.7L158.4 236.7L158 236.7L157.6 236.8L157.2 236.8L156.7 236.9L156.3 236.9L155.9 237L155.5 237.1L155.1 237.2L154.7 237.2L154.3 237.3L154 237.4L153.6 237.5L153.2 237.7L152.8 237.8L152.4 237.9L152 238L151.6 238.2L151.2 238.3L150.9 238.5L150.5 238.7L150.1 238.8L149.8 239L149.4 239.2L149 239.4L148.7 239.6L148.3 239.8L148 240L147.6 240.2L147.3 240.4L146.9 240.6L146.6 240.9L146.3 241.1L145.9 241.3L145.6 241.6L145.3 241.8L145 242.1L144.7 242.4L144.4 242.6L144.1 242.9L143.8 243.2L143.5 243.5L143.2 243.8L142.9 244.1L142.6 244.4L142.4 244.7L142.1 245L141.8 245.3L141.6 245.6L141.3 245.9L141.1 246.3L140.9 246.6L140.6 246.9L140.4 247.3L140.2 247.6L140 248L139.8 248.3L139.6 248.7L139.4 249L139.2 249.4L139 249.8L138.8 250.1L138.7 250.5L138.5 250.9L138.3 251.2L138.2 251.6L138 252L137.9 252.4L137.8 252.8L137.7 253.2L137.5 253.6L137.4 254L137.3 254.3L137.2 254.7L137.2 255.1L137.1 255.5L137 255.9L136.9 256.3L136.9 256.7L136.8 257.2L136.8 257.6L136.7 258L136.7 258.4L136.7 258.8L136.7 259.2L136.6 259.6L136.6 260L136.6 1000Z"/><path fill="currentColor" d="M40 790L0 790L0 760L-0 756.9L-0.2 754L-0.3 751.3L-0.6 748.6L-0.9 746.1L-1.4 743.8L-1.8 741.5L-2.4 739.4L-3 737.4L-3.7 735.6L-4.5 733.8L-5.4 732.2L-6.3 730.6L-7.2 729.2L-8.3 727.9L-9.4 726.7L-10.6 725.6L-11.8 724.5L-13.1 723.6L-14.5 722.7L-15.9 722L-17.4 721.3L-19 720.7L-20.6 720.2L-22.3 719.7L-24.1 719.3L-25.9 719L-27.7 718.7L-29.7 718.5L-31.6 718.4L-33.7 718.3L-35.8 718.3L-37.9 718.3L-40.1 718.3L-42.4 718.4L-44.7 718.6L-47 718.8L-49.5 719L-51.9 719.2L-54.4 719.4L-57 719.7L-59.6 720L-62.3 720.4L-65 720.7L-67.8 721L-70.6 721.4L-73.4 721.7L-76.3 722.1L-79.2 722.4L-82.2 722.8L-85.3 723.1L-88.3 723.5L-91.4 723.8L-94.6 724.1L-97.8 724.4L-101 724.6L-104.3 724.8L-107.6 725L-111 725.2L-114.4 725.3L-117.8 725.4L-121.2 725.5L-124.7 725.5L-128.3 725.4L-131.8 725.3L-135.4 725.2L-139.1 725L-142.7 724.7L-146.4 724.4L-150.1 724L-153.9 723.5L-157.7 722.9L-161.5 722.3L-165.3 721.6L-169.2 720.8L-173.1 720L-177 719L-180.9 718L-184.9 716.8L-188.9 715.6L-192.9 714.2L-196.9 712.8L-201 711.2L-205 709.6L-209.1 707.8L-213.3 705.9L-217.4 703.9L-221.5 701.8L-225.7 699.5L-229.9 697.1L-234.1 694.6L-238.3 691.9L-242.6 689.1L-246.8 686.2L-251.1 683.1L-255.3 679.9L-259.6 676.5L-263.9 673L-268.2 669.3L-272.6 665.4L-276.9 661.4L-281.2 657.2L-285.6 652.9L-289.9 648.3L-294.3 643.6L-298.6 638.8L-303 633.7L-307.4 628.5L-311.8 623L-316.1 617.4L-320.5 611.6L-324.9 605.6L-329.3 599.4L-333.7 592.9L-338.1 586.3L-342.5 579.5L-346.9 572.4L-351.2 565.2L-355.6 557.7L-360 550L-358.1 547L-356.2 544.1L-354.2 541.3L-352.3 538.7L-350.3 536.1L-348.3 533.6L-346.4 531.1L-344.3 528.8L-342.3 526.6L-340.3 524.4L-338.2 522.4L-336.1 520.4L-334 518.5L-331.9 516.7L-329.8 515L-327.7 513.3L-325.5 511.7L-323.3 510.2L-321.2 508.8L-319 507.5L-316.7 506.2L-314.5 505L-312.3 503.8L-310 502.7L-307.7 501.7L-305.4 500.8L-303.1 499.9L-300.8 499L-298.5 498.3L-296.1 497.6L-293.7 496.9L-291.4 496.3L-289 495.8L-286.5 495.3L-284.1 494.8L-281.7 494.5L-279.2 494.1L-276.7 493.8L-274.2 493.6L-271.7 493.3L-269.2 493.2L-266.7 493.1L-264.1 493L-261.6 492.9L-259 492.9L-256.4 492.9L-253.8 493L-251.2 493.1L-248.5 493.2L-245.9 493.3L-243.2 493.5L-240.5 493.7L-237.8 493.9L-235.1 494.2L-232.4 494.4L-229.7 494.7L-226.9 495L-224.1 495.4L-221.3 495.7L-218.5 496.1L-215.7 496.4L-212.9 496.8L-210.1 497.2L-207.2 497.6L-204.3 498L-201.5 498.4L-198.6 498.8L-195.6 499.3L-192.7 499.7L-189.8 500.1L-186.8 500.5L-183.8 500.9L-180.9 501.4L-177.9 501.8L-174.8 502.2L-171.8 502.6L-168.8 502.9L-165.7 503.3L-162.6 503.7L-159.6 504L-156.5 504.3L-153.4 504.6L-150.2 504.9L-147.1 505.2L-143.9 505.4L-140.8 505.7L-137.6 505.9L-134.4 506L-131.2 506.2L-128 506.3L-124.7 506.4L-121.5 506.4L-118.2 506.5L-114.9 506.4L-111.6 506.4L-108.3 506.3L-105 506.2L-101.7 506L-98.3 505.8L-95 505.5L-91.6 505.3L-88.2 504.9L-84.8 504.5L-81.4 504.1L-78 503.6L-74.6 503L-71.1 502.4L-67.6 501.8L-64.2 501.1L-60.7 500.3L-57.2 499.5L-53.6 498.6L-50.1 497.6L-46.6 496.6L-43 495.5L-39.4 494.4L-35.8 493.2L-32.3 491.9L-28.6 490.5L-25 489.1L-23.9 488.6L-22.8 488.1L-21.8 487.6L-20.7 487.1L-19.7 486.5L-18.7 485.8L-17.7 485.2L-16.7 484.5L-15.8 483.8L-14.8 483.1L-13.9 482.3L-13 481.5L-12.2 480.7L-11.3 479.9L-10.5 479L-9.7 478.1L-9 477.2L-8.2 476.3L-7.5 475.3L-6.8 474.4L-6.2 473.4L-5.6 472.4L-5 471.3L-4.4 470.3L-3.9 469.2L-3.4 468.1L-2.9 467L-2.5 465.9L-2.1 464.8L-1.7 463.7L-1.4 462.6L-1.1 461.4L-0.9 460.2L-0.6 459.1L-0.4 457.9L-0.3 456.7L-0.2 455.6L-0.1 454.4L-0 453.2L0 452L0 422L40 422Z"/></svg>';

function renderConsoleUnavailableHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>Leaf Agent — 控制台界面尚未构建</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #F2F5F3; --sheet: #FCFCFC; --well: #F7F9F8; --rule: #E1E7E4;
      --strong: #121C19; --ink: #1C2321; --ink-2: #3C4744; --muted: #4E5A57;
      --sig: #056957; --sig-ink: #F6FBF8;
      --warn: #854D12; --warn-surface: color-mix(in oklch, var(--warn) 10%, var(--sheet)); --warn-edge: color-mix(in oklch, var(--warn) 34%, var(--sheet));
      --shadow: 0 1px 2px rgb(0 0 0 / .06);
      --font-ui: -apple-system, BlinkMacSystemFont, "Segoe UI Variable", "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans", "Noto Sans CJK SC", system-ui, sans-serif;
      --font-mono: ui-monospace, "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        color-scheme: dark;
        --bg: #141717; --sheet: #1D1F1F; --well: #181A1A; --rule: #303635;
        --strong: #EDF1F0; --ink: #DBE1DF; --ink-2: #B5BEBB; --muted: #9AA4A1;
        --sig: #80C6AF; --sig-ink: #152820;
        --warn: #D9AE73; --warn-surface: color-mix(in oklch, var(--warn) 16%, var(--bg)); --warn-edge: color-mix(in oklch, var(--warn) 40%, var(--bg));
        --shadow: 0 1px 2px rgb(0 0 0 / .24);
      }
    }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; font: 14px/1.6 var(--font-ui); color: var(--ink); background: var(--bg); }
    .card { width: min(100%, 640px); background: var(--sheet); border: 1px solid var(--rule); border-radius: 12px; padding: 28px; box-shadow: var(--shadow); }
    .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 16px; }
    .mark { display: inline-grid; place-items: center; width: 32px; height: 32px; flex: none; border-radius: 9px; background: var(--sig); color: var(--sig-ink); }
    .mark svg { height: 18px; width: auto; display: block; }
    .brand-name { font-size: 15px; font-weight: 600; color: var(--strong); }
    .badge { margin-left: auto; display: inline-block; font-size: 12px; font-weight: 500; color: var(--warn); background: var(--warn-surface); border: 1px solid var(--warn-edge); border-radius: 999px; padding: 2px 10px; }
    h1 { font-size: 18px; line-height: 1.35; margin: 0 0 10px; font-weight: 600; color: var(--strong); }
    pre { margin: 12px 0; background: var(--well); color: var(--ink-2); border: 1px solid var(--rule); padding: 12px 14px; border-radius: 7px; overflow-x: auto; font-size: 13px; line-height: 1.55; }
    code { font-family: var(--font-mono); font-size: 0.92em; }
    p { margin: 10px 0; color: var(--muted); }
    p code { padding: 1px 5px; border-radius: 5px; background: var(--well); color: var(--ink); }
    a { color: var(--sig); text-underline-offset: 2px; }
  </style>
</head>
<body>
  <main class="card">
    <div class="brand">
      <span class="mark">${CANONICAL_LEAF_MARK_SVG}</span>
      <span class="brand-name">Leaf Agent</span>
      <span class="badge">HTTP 503 &middot; 未构建界面</span>
    </div>
    <h1>Leaf Agent 控制台界面尚未构建</h1>
    <p>本地网关已正常启动（<a href="/healthz">/healthz</a>），但未找到已构建的 Web 控制台静态产物（<code>apps/console/dist</code>）。</p>
    <p>请在仓库根目录先构建控制台界面，再重新启动 <code>leaf up</code>：</p>
    <pre><code>npm run build:console
node ./packages/cli/bin/leaf.mjs up</code></pre>
    <p>也可以执行完整源码构建（<code>npm run build</code>），或通过环境变量 <code>LEAF_CONSOLE_DIST_DIR</code> 指向已构建好的 <code>apps/console/dist</code> 目录。</p>
  </main>
</body>
</html>`;
}

async function tryServeArtifactLib(
  req: IncomingMessage,
  method: string,
  pathname: string,
  res: ServerResponse,
): Promise<boolean> {
  if (pathname !== '/artifact-libs' && !pathname.startsWith('/artifact-libs/')) {
    return false;
  }
  if (method !== 'GET' && method !== 'HEAD') {
    return false;
  }
  const filePath = BUNDLED_ARTIFACT_LIBS[pathname];
  if (!filePath) {
    applyStaticSecurityHeaders(res);
    sendError(res, 404, 'ASSET_NOT_FOUND', `Static asset not found: ${pathname}`);
    return true;
  }
  const fileStat = await statFileAsync(filePath);
  if (!fileStat) {
    applyStaticSecurityHeaders(res);
    sendError(res, 404, 'ASSET_NOT_FOUND', `Static asset not found: ${pathname}`);
    return true;
  }
  const payload = await staticAssetCache.getOrLoadAsync(filePath, fileStat);
  applyStaticSecurityHeaders(res);
  await sendCompressedPayloadAsync(req, res, payload, {
    contentType: STATIC_MIME_TYPES['.js'] ?? 'application/javascript; charset=utf-8',
    cacheControl: 'public, max-age=86400',
    method,
    compressible: true,
    onCompressed: (ms) => recordResponseStage(res, 'compressMs', ms),
  });
  return true;
}

export async function handleStaticAndFallback(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, pathname } = r;

  // Same-origin offline artifact libraries (e.g. /artifact-libs/chart.umd.js) work even without consoleDistDir
  if (await tryServeArtifactLib(req, method, pathname, res)) {
    return true;
  }

  // Static Console hosting & SPA fallback (LEAF_CONSOLE_DIST_DIR)
  const configuredDistDir = ctx.config.consoleDistDir?.trim() || '';
  if (configuredDistDir) {
    if (await tryServeConsoleStatic(configuredDistDir, req, method, pathname, res, ctx.config.requireAuth)) {
      return true;
    }
  }

  // Diagnostic HTML page when consoleDistDir is not built/configured (never serve a silent 200 white screen)
  if (!configuredDistDir && (method === 'GET' || method === 'HEAD') && (pathname === '/' || pathname === '/index.html')) {
    const html = renderConsoleUnavailableHtml();
    res.writeHead(503, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(html)),
      'Cache-Control': 'no-store',
      ...STATIC_SECURITY_HEADERS,
    });
    res.end(method === 'HEAD' ? undefined : html);
    return true;
  }
  if (method === 'GET' && pathname === '/manifest.webmanifest') {
    applyStaticSecurityHeaders(res);
    sendJson(res, 200, {
      name: 'Leaf Agent',
      short_name: 'Leaf',
      start_url: '/',
      display: 'standalone',
      background_color: '#F2F5F3',
      theme_color: '#056957',
    });
    return true;
  }
  if (
    (method === 'GET' || method === 'HEAD') &&
    (pathname === '/icon-180.png' ||
      pathname === '/icon-512.png' ||
      pathname === '/assets' ||
      pathname.startsWith('/assets/'))
  ) {
    applyStaticSecurityHeaders(res);
    res.setHeader('Cache-Control', 'no-store');
    if (method === 'HEAD') {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end();
    } else {
      sendError(res, 404, 'ASSET_NOT_FOUND', `Static asset not found: ${pathname}`);
    }
    return true;
  }

  return false;
}
