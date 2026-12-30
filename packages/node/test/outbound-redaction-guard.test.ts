import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { findSecretViolation, redactSecrets } from '../../platform/src/index.ts';
import {
  sanitizeOutboundManifestSummary,
  sanitizeOutboundText,
  sanitizeTurnCompletePayload,
  sanitizeTurnProgressPayload,
} from '../src/guardrails/outbound-redaction-guard.ts';

function joinParts(...parts: string[]): string {
  return parts.join('');
}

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

  it('recognizes [REDACTED_PATH], [REDACTED_LAN_IP], and [redacted ...] placeholders without collapsing reports', () => {
    const samples = [
      'OPENAI_API_KEY=[REDACTED_PATH]',
      'OPENAI_API_KEY="[REDACTED_PATH]"',
      '`OPENAI_API_KEY=[REDACTED_PATH]`',
      'OPENAI_API_KEY=[REDACTED_LAN_IP]',
      'OPENAI_API_KEY=[redacted path]',
      'OPENAI_API_KEY="[redacted by guard]"',
      'api_key=[REDACTED foo] ok',
      'api_key: [REDACTED foo] ok',
      'api_key: [redacted path] ok',
      'api_key: [REDACTED_PATH]',
      'api_key: [REDACTED_LAN_IP]',
      'X-Leaf-Token: [redacted by guard]',
      'api_key=[REDACTED] foo] ok',
      'api_key: [REDACTED] foo] ok',
      'Cookie: sid=[REDACTED_PATH]; Path=[REDACTED_PATH]',
      'Cookie: sid=[REDACTED_LAN_IP]; HttpOnly',
      'Cookie: sid=[redacted path]; HttpOnly',
      'https://example.com/api?key=[REDACTED_PATH]&alt=sse',
      'https://example.com/api?key=[REDACTED_LAN_IP]&alt=sse',
      'Authorization: Token [REDACTED_PATH]',
      'Authorization: Basic [REDACTED_LAN_IP]',
    ];
    for (const sample of samples) {
      assert.equal(findSecretViolation(sample, 'test'), null, `unexpected violation on safe placeholder: ${sample}`);
      const out = sanitizeOutboundText(`Report header: ${sample} — report footer`);
      assert.notEqual(out, '[REDACTED_SECRET_CONTENT]', `collapsed safe placeholder: ${sample}`);
      assert.ok(out.includes('Report header:') && out.includes('report footer'), `lost surrounding prose: ${out}`);
    }
  });

  it('redacts every secret rule, cookie, env/JSON assignment, and private path inline without nuking surrounding 50 KB report prose', () => {
    const syntheticSamples: ReadonlyArray<{ label: string; raw: string; leakedNeedle: string }> = [
      {
        label: 'pem_private_key',
        raw: joinParts('-----BEGIN ', 'RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestbody\n-----END ', 'RSA PRIVATE KEY-----'),
        leakedNeedle: 'MIIEowIBAAKCAQEAtestbody',
      },
      {
        label: 'anthropic_api_key',
        raw: joinParts('sk', '-ant-', 'api03-1234567890abcdef'),
        leakedNeedle: 'api03-1234567890abcdef',
      },
      {
        label: 'openai_or_sk_api_key',
        raw: joinParts('sk', '-proj-', '1234567890abcdefghij'),
        leakedNeedle: '1234567890abcdefghij',
      },
      {
        label: 'openrouter_sk_api_key',
        raw: joinParts('sk', '-or-v1-', '0123456789abcdef0123456789abcdef'),
        leakedNeedle: '0123456789abcdef0123456789abcdef',
      },
      {
        label: 'stripe_secret_key',
        raw: joinParts('sk', '_live_', '51NabcDEF0123456789xyz'),
        leakedNeedle: '51NabcDEF0123456789xyz',
      },
      {
        label: 'stripe_restricted_key',
        raw: joinParts('rk', '_live_', '51NabcDEF0123456789xyz'),
        leakedNeedle: '51NabcDEF0123456789xyz',
      },
      {
        label: 'groq_api_key',
        raw: joinParts('g', 'sk_', '0123456789abcdefghijkl'),
        leakedNeedle: '0123456789abcdefghijkl',
      },
      {
        label: 'xai_api_key',
        raw: joinParts('x', 'ai-', '0123456789abcdefghijkl'),
        leakedNeedle: '0123456789abcdefghijkl',
      },
      {
        label: 'perplexity_api_key',
        raw: joinParts('pp', 'lx-', '0123456789abcdefghijkl'),
        leakedNeedle: '0123456789abcdefghijkl',
      },
      {
        label: 'huggingface_token',
        raw: joinParts('h', 'f_', '0123456789abcdefghijkl'),
        leakedNeedle: '0123456789abcdefghijkl',
      },
      {
        label: 'gitlab_token',
        raw: joinParts('gl', 'pat-', '0123456789abcdefghij'),
        leakedNeedle: '0123456789abcdefghij',
      },
      {
        label: 'tavily_api_key',
        raw: joinParts('tv', 'ly-', '0123456789abcdefghij'),
        leakedNeedle: '0123456789abcdefghij',
      },
      {
        label: 'google_api_key',
        raw: joinParts('AI', 'za', 'SyA0123456789abcdef'),
        leakedNeedle: 'SyA0123456789abcdef',
      },
      {
        label: 'google_oauth_token',
        raw: joinParts('ya', '29.', 'a0AfH6SMB0123456789'),
        leakedNeedle: 'a0AfH6SMB0123456789',
      },
      {
        label: 'google_oauth_refresh_token',
        raw: joinParts('1/', '/', '0gABCDEF0123456789_-abcdefghij'),
        leakedNeedle: '0gABCDEF0123456789_-abcdefghij',
      },
      {
        label: 'github_token',
        raw: joinParts('gh', 'p_', '0123456789abcdef'),
        leakedNeedle: '0123456789abcdef',
      },
      {
        label: 'slack_token',
        raw: joinParts('xox', 'b-', '1234567890-abcdef'),
        leakedNeedle: '1234567890-abcdef',
      },
      {
        label: 'aws_access_key_id',
        raw: joinParts('AK', 'IA', '0123456789ABCDEF'),
        leakedNeedle: '0123456789ABCDEF',
      },
      {
        label: 'aliyun_access_key_id',
        raw: joinParts('LT', 'AI', '0123456789abcdef'),
        leakedNeedle: '0123456789abcdef',
      },
      {
        label: 'feishu_webhook_url',
        raw: joinParts('https://open.feishu.cn/', 'open-apis/bot/v2/hook/a1b2c3d4-e5f6-7890-abcd'),
        leakedNeedle: 'a1b2c3d4-e5f6-7890-abcd',
      },
      {
        label: 'slack_webhook_url',
        raw: joinParts('https://hooks.slack.com/', 'services/T01234567/B89ABCDEF/0123456789abcdef'),
        leakedNeedle: '0123456789abcdef',
      },
      {
        label: 'discord_webhook_url',
        raw: joinParts('https://discord.com/api/', 'webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz'),
        leakedNeedle: 'abcdefghijklmnopqrstuvwxyz',
      },
      {
        label: 'credentialed_url',
        raw: 'https://deploy_user:super_secret_pw99@192.168.1.5:8080/repo.git',
        leakedNeedle: 'super_secret_pw99',
      },
      {
        label: 'url_query_key',
        raw: 'https://example.com/v1/models?key=custom_query_secret_987654&alt=sse',
        leakedNeedle: 'custom_query_secret_987654',
      },
      {
        label: 'authorization_header',
        raw: 'Authorization: Basic dXNlcjpwYXNzd29yZA==',
        leakedNeedle: 'dXNlcjpwYXNzd29yZA==',
      },
      {
        label: 'bearer_token',
        raw: 'Authorization: Bearer bearer_secret_token_987654',
        leakedNeedle: 'bearer_secret_token_987654',
      },
      {
        label: 'jwt_token',
        raw: joinParts('eyJ', 'hbGciOiJIUzI1NiJ9.eyJpZCI6MX0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'),
        leakedNeedle: 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
      },
      {
        label: 'leaf_pairing_code',
        raw: joinParts('lp', '_', '0123456789abcdefghijkl'),
        leakedNeedle: '0123456789abcdefghijkl',
      },
      {
        label: 'leaf_session_token',
        raw: joinParts('owner.1766638579000.0123456789abcdef.', 'a1b2c3d4'.repeat(8)),
        leakedNeedle: 'a1b2c3d4'.repeat(8),
      },
      {
        label: 'cookie_header',
        raw: 'Cookie: sid=cookie_secret_alpha; csrf=cookie_secret_beta',
        leakedNeedle: 'cookie_secret_alpha',
      },
      {
        label: 'set_cookie_with_path',
        raw: 'Set-Cookie: leaf_session=session_secret_gamma; Path=/Users/alice/app; HttpOnly',
        leakedNeedle: 'session_secret_gamma',
      },
      {
        label: 'env_assignment_single_quoted',
        raw: "OPENCODE_API_KEY: 'placeholder-env-key'",
        leakedNeedle: 'placeholder-env-key',
      },
      {
        label: 'env_assignment_double_quoted',
        raw: 'OPENAI_API_KEY="quoted_env_secret_123"',
        leakedNeedle: 'quoted_env_secret_123',
      },
      {
        label: 'env_assignment_path_value',
        raw: 'OPENAI_API_KEY=/Users/alice/secrets/key.txt',
        leakedNeedle: '/Users/alice/secrets/key.txt',
      },
      {
        label: 'env_assignment_glued_adjacent',
        raw: 'api_key="glued_secret_one"password="glued_secret_two"',
        leakedNeedle: 'glued_secret_one',
      },
      {
        label: 'env_assignment_glued_path',
        raw: 'api_key="glued_path_secret"/Users/alice/repo',
        leakedNeedle: 'glued_path_secret',
      },
      {
        label: 'json_secret_field',
        raw: '{"api_key":"json_field_secret_999","safe":"kept"}',
        leakedNeedle: 'json_field_secret_999',
      },
    ];

    const wrappers: ReadonlyArray<(s: string) => string> = [
      (s) => s,
      (s) => `\`${s}\``,
      (s) => `(${s})`,
      (s) => `[${s}]`,
      (s) => `{${s}}`,
      (s) => `<${s}>`,
      (s) => `${s}.`,
      (s) => `${s}:`,
      (s) => `**${s}**`,
      (s) => `| \`${s}\` | /Users/alice/work/repo | 192.168.1.42 |`,
      (s) => JSON.stringify({ msg: `See \`${s}\` at /Users/alice/work/test.ts on 10.0.0.5` }),
    ];

    for (const sample of syntheticSamples) {
      for (const wrap of wrappers) {
        const input = `BEGIN_MARKER ${wrap(sample.raw)} END_MARKER`;
        const out = sanitizeOutboundText(input);
        assert.notEqual(
          out,
          '[REDACTED_SECRET_CONTENT]',
          `nuked entire text for ${sample.label}: ${input}`,
        );
        assert.ok(
          out.includes('BEGIN_MARKER') && out.includes('END_MARKER'),
          `lost surrounding markers for ${sample.label}: ${out}`,
        );
        assert.equal(
          out.includes(sample.leakedNeedle),
          false,
          `leaked secret needle for ${sample.label}: ${out}`,
        );
        assert.equal(out.includes('/Users/alice'), false, `leaked private path for ${sample.label}: ${out}`);
        assert.equal(out.includes('192.168.1.42'), false, `leaked LAN IP for ${sample.label}: ${out}`);
        assert.equal(findSecretViolation(out, 'outboundText'), null, `violation survived for ${sample.label}: ${out}`);
        // Idempotent under repeated outbound sanitization
        assert.notEqual(sanitizeOutboundText(out), '[REDACTED_SECRET_CONTENT]');
      }
    }

    // Large ~50 KB report with embedded markdown-quoted env assignments, cookies, and /Users/... paths
    const proseBlock = 'Hardware verification summary line: all assertions recorded cleanly.\n'.repeat(750);
    const largeReport = [
      '# Live Verification Report',
      proseBlock,
      '- Failure note: `OPENCODE_API_KEY: \'placeholder-env-key\'` in `/Users/dev/repo/packages/node/test/cli-discovery-paths.test.ts` (192.168.1.99)',
      '- Secondary header: `Cookie: sid=live_cookie_val_123; Path=/Users/dev/app` and `OPENAI_API_KEY=/Users/dev/key.txt`.',
      '## Final Verdict: 16 passed, 0 failed.',
    ].join('\n');
    assert.ok(largeReport.length > 50_000);
    const sanitizedLarge = sanitizeOutboundText(largeReport);
    assert.notEqual(sanitizedLarge, '[REDACTED_SECRET_CONTENT]');
    assert.ok(sanitizedLarge.includes('# Live Verification Report'));
    assert.ok(sanitizedLarge.includes('## Final Verdict: 16 passed, 0 failed.'));
    assert.equal(sanitizedLarge.includes('placeholder-env-key'), false);
    assert.equal(sanitizedLarge.includes('live_cookie_val_123'), false);
    assert.equal(sanitizedLarge.includes('/Users/dev'), false);
    assert.equal(sanitizedLarge.includes('192.168.1.99'), false);
    assert.equal(findSecretViolation(sanitizedLarge, 'outboundText'), null);
  });

  it('still redacts real secret suffixes glued onto [REDACTED] placeholders', () => {
    const glued = [
      ['api_key=[REDACTED]real_leaked_secret', 'real_leaked_secret'],
      ['api_key=[REDACTED]:second_leaked_secret', 'second_leaked_secret'],
      ['api_key=[REDACTED]/third_leaked_secret', 'third_leaked_secret'],
      ['api_key: [REDACTED]colon_leaked_secret', 'colon_leaked_secret'],
      ['api_key: [REDACTED]:colon_second_secret', 'colon_second_secret'],
      ['api_key: [REDACTED]/colon_third_secret', 'colon_third_secret'],
      ['api_key=' + joinParts('sk', '-ant-', '1234567890abcdef') + ':fourth_leaked_secret', 'fourth_leaked_secret'],
      ['Cookie: sid=[REDACTED]fifth_leaked_secret', 'fifth_leaked_secret'],
    ] as const;
    for (const [raw, needle] of glued) {
      const redacted = redactSecrets(`prefix ${raw} suffix`);
      assert.equal(redacted.includes(needle), false, `leaked glued suffix "${needle}" in ${redacted}`);
      assert.equal(findSecretViolation(redacted, 'test'), null);
      const out = sanitizeOutboundText(`prefix ${raw} suffix`);
      assert.equal(out.includes(needle), false, `leaked glued suffix "${needle}" in outbound ${out}`);
      assert.ok(out.includes('prefix') && out.includes('suffix'));
    }
  });
});
