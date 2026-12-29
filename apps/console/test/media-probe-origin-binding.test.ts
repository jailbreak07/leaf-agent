import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { runProbeA } from "../e2e/inspect/probes-core.ts";
import type { ProbeContext } from "../e2e/inspect/types.ts";

type Listener = (...args: unknown[]) => void;

interface MockScenario {
  mode: 'seed' | 'clone';
  allowUnclonedMedia404?: boolean;
  extraResponses?: Array<{ url: string; status: number; contentType?: string }>;
  extraConsoleErrors?: Array<{ text: string; locationUrl?: string }>;
}

function createMockBrowserForProbeA(baseUrl: string, scenario: MockScenario) {
  const listeners = new Map<string, Listener[]>();
  const emit = (event: string, payload: unknown) => {
    for (const fn of listeners.get(event) ?? []) {
      fn(payload);
    }
  };

  const page = {
    on(event: string, fn: Listener) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    async goto() {
      const emitRes = (url: string, status: number, contentType = 'application/octet-stream') => {
        emit('response', {
          url: () => url,
          status: () => status,
          headers: () => ({ 'content-type': contentType }),
        });
      };
      emitRes(`${baseUrl}/`, 200, 'text/html');
      emitRes(`${baseUrl}/assets/app.js`, 200, 'application/javascript');
      emitRes(`${baseUrl}/assets/app.css`, 200, 'text/css');
      emitRes(`${baseUrl}/api/bootstrap`, 200, 'application/json');
      emitRes(`${baseUrl}/api/sync/stream`, 200, 'text/event-stream');

      for (const r of scenario.extraResponses ?? []) {
        emitRes(r.url, r.status, r.contentType);
      }
      for (const c of scenario.extraConsoleErrors ?? []) {
        emit('console', {
          type: () => 'error',
          text: () => c.text,
          location: () => ({ url: c.locationUrl ?? '' }),
        });
      }
    },
    locator() {
      return {
        async waitFor() {
          return undefined;
        },
      };
    },
    async evaluate() {
      return 'open';
    },
    async waitForTimeout() {
      return undefined;
    },
  };

  return {
    async newContext() {
      return {
        async addInitScript() {
          return undefined;
        },
        async newPage() {
          return page;
        },
        async close() {
          return undefined;
        },
      };
    },
  };
}

function makeCtx(baseUrl: string, scenario: MockScenario): ProbeContext {
  return {
    browser: createMockBrowserForProbeA(baseUrl, scenario),
    baseUrl,
    mode: scenario.mode,
    ...(scenario.allowUnclonedMedia404 !== undefined ? { allowUnclonedMedia404: scenario.allowUnclonedMedia404 } : {}),
    seededIssueWithHtml: 'I1',
    seededPlainIssue: 'I2',
    seededTurnTraceMessageId: 'msg-1',
  };
}

describe("Probe A allowUnclonedMedia404 origin binding and strict failure matrix", () => {
  const BASE_URL = 'http://127.0.0.1:41234';

  it('1. seed mode + same-origin media 404 FAILS', async () => {
    const res = await runProbeA(
      makeCtx(BASE_URL, {
        mode: 'seed',
        allowUnclonedMedia404: false,
        extraResponses: [{ url: `${BASE_URL}/api/images/missing.png`, status: 404 }],
      }),
    );
    assert.equal(res.ok, false);
    assert.match(res.failures.join(' '), /HTTP >=400.*404 \/api\/images\/missing\.png/);
  });

  it('2. clone mode + same-origin media 404 (images & attachments + matching network console 404) PASSES', async () => {
    const res = await runProbeA(
      makeCtx(BASE_URL, {
        mode: 'clone',
        allowUnclonedMedia404: true,
        extraResponses: [
          { url: `${BASE_URL}/api/images/uncloned-1.png`, status: 404 },
          { url: `${BASE_URL}/api/attachments/uncloned-2.pdf`, status: 404 },
        ],
        extraConsoleErrors: [
          {
            text: 'Failed to load resource: the server responded with a status of 404 (Not Found)',
            locationUrl: `${BASE_URL}/api/images/uncloned-1.png`,
          },
        ],
      }),
    );
    assert.equal(res.ok, true, res.failures.join('; '));
    assert.equal(res.diagnostics.unclonedMedia404Count, 2);
  });

  it('3. clone mode + cross-origin media 404 FAILS (origin binding blocks cross-origin spoof)', async () => {
    const res = await runProbeA(
      makeCtx(BASE_URL, {
        mode: 'clone',
        allowUnclonedMedia404: true,
        extraResponses: [{ url: 'https://evil.example/api/images/spoof.png', status: 404 }],
        extraConsoleErrors: [
          {
            text: 'Failed to load resource: the server responded with a status of 404 (Not Found)',
            locationUrl: 'https://evil.example/api/images/spoof.png',
          },
        ],
      }),
    );
    assert.equal(res.ok, false);
    assert.equal(res.diagnostics.unclonedMedia404Count, 0);
    assert.ok(res.failures.some((f) => f.includes('HTTP >=400')));
    assert.ok(res.failures.some((f) => f.includes('console.error')));
  });

  it('4. clone mode + same-origin media 500 FAILS', async () => {
    const res = await runProbeA(
      makeCtx(BASE_URL, {
        mode: 'clone',
        allowUnclonedMedia404: true,
        extraResponses: [{ url: `${BASE_URL}/api/images/broken.png`, status: 500 }],
      }),
    );
    assert.equal(res.ok, false);
    assert.match(res.failures.join(' '), /HTTP >=400.*500 \/api\/images\/broken\.png/);
  });

  it('5. clone mode + /api/bootstrap 404 FAILS', async () => {
    const res = await runProbeA(
      makeCtx(BASE_URL, {
        mode: 'clone',
        allowUnclonedMedia404: true,
        extraResponses: [{ url: `${BASE_URL}/api/bootstrap`, status: 404, contentType: 'application/json' }],
      }),
    );
    assert.equal(res.ok, false);
    assert.match(res.failures.join(' '), /404 \/api\/bootstrap/);
  });

  it('6. clone mode + /assets/x.js 404 and JS console.error("...status of 404...") FAIL', async () => {
    const res = await runProbeA(
      makeCtx(BASE_URL, {
        mode: 'clone',
        allowUnclonedMedia404: true,
        extraResponses: [{ url: `${BASE_URL}/assets/x.js`, status: 404, contentType: 'text/plain' }],
        extraConsoleErrors: [
          {
            text: 'App failed: server returned status of 404 while loading chunk',
            locationUrl: `${BASE_URL}/assets/x.js`,
          },
        ],
      }),
    );
    assert.equal(res.ok, false);
    assert.ok(res.failures.some((f) => f.includes('404 /assets/x.js')));
    assert.ok(res.failures.some((f) => f.includes('console.error')));
  });
});
