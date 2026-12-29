import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  sanitizeOutboundManifestSummary,
  sanitizeOutboundText,
  sanitizeTurnCompletePayload,
  sanitizeTurnProgressPayload,
} from '../src/guardrails/outbound-redaction-guard.ts';

describe('@leaf/node outbound redaction guard', () => {
  it('scrubs private POSIX and Windows host filesystem paths from outbound text', () => {
    const input =
      'Failed reading /home/alice/project/src/index.ts, /Users/bob/workspace/app, ' +
      '/srv/worker-box/repo/config.json, and C:\\Users\\carol\\code\\app.ts.';
    const out = sanitizeOutboundText(input);
    assert.equal(out.includes('/home/alice'), false);
    assert.equal(out.includes('/Users/bob'), false);
    assert.equal(out.includes('/srv/worker-box'), false);
    assert.equal(out.includes('C:\\Users\\carol'), false);
    assert.equal(
      out,
      'Failed reading [REDACTED_PATH], [REDACTED_PATH], [REDACTED_PATH], and [REDACTED_PATH].',
    );
  });

  it('scrubs RFC1918 LAN IPv4 addresses while preserving public IPs and semver strings', () => {
    const input = 'LAN nodes 192.168.1.42, 10.0.0.7, 172.16.4.9, 172.31.255.254; public 8.8.8.8; v1.10.0.0.1';
    const out = sanitizeOutboundText(input);
    assert.equal(out.includes('192.168.1.42'), false);
    assert.equal(out.includes('10.0.0.7'), false);
    assert.equal(out.includes('172.16.4.9'), false);
    assert.equal(out.includes('172.31.255.254'), false);
    assert.ok(out.includes('8.8.8.8'));
    assert.ok(out.includes('v1.10.0.0.1'));
  });

  it('redacts private paths and LAN IPs across progress, completion, and manifest payloads', () => {
    const prog = sanitizeTurnProgressPayload({
      summary: 'Working in /Users/dev/project via 192.168.10.5',
      telemetry: { exitAttribution: 'err at /home/dev/app.ts' } as never,
    });
    assert.equal(prog.summary?.includes('/Users/dev'), false);
    assert.equal(prog.summary?.includes('192.168.10.5'), false);
    assert.equal(prog.telemetry?.exitAttribution?.includes('/home/dev'), false);

    const comp = sanitizeTurnCompletePayload({
      error: 'ENOENT: /srv/runner/tmp/file on 10.1.2.3',
    });
    assert.equal(comp.error?.includes('/srv/runner'), false);
    assert.equal(comp.error?.includes('10.1.2.3'), false);

    const manifest = sanitizeOutboundManifestSummary({
      note: 'path=/home/user/repo ip=172.20.0.5',
    });
    assert.equal(String(manifest.note).includes('/home/user'), false);
    assert.equal(String(manifest.note).includes('172.20.0.5'), false);
  });
});
