#!/usr/bin/env node
/**
 * Isolated DingTalk QR bot-registration & Stream handshake verification script.
 *
 * Usage:
 *   # Generate a live QR verification URL & user code (exits immediately):
 *   node scripts/verify-dingtalk-qr.ts --begin-only
 *
 *   # Generate QR URL, poll until scanned & confirmed, and probe OAuth + Stream open:
 *   node scripts/verify-dingtalk-qr.ts --poll --probe-stream
 *
 * Security:
 *   - Uses an isolated temporary directory; never touches /var/lib/leaf or /run/leaf*.
 *   - Never prints raw client_secret or device_code to stdout.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  DingTalkApiClient,
  DingTalkPairingProvider,
  resolveDingTalkConfig,
} from '../packages/adapter-dingtalk/src/index.ts';

interface CliFlags {
  readonly beginOnly: boolean;
  readonly poll: boolean;
  readonly probeStream: boolean;
  readonly json: boolean;
  readonly source?: string;
}

function parseFlags(argv: readonly string[]): CliFlags {
  let beginOnly = false;
  let poll = false;
  let probeStream = false;
  let json = false;
  let source: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--begin-only') beginOnly = true;
    else if (arg === '--poll') poll = true;
    else if (arg === '--probe-stream') probeStream = true;
    else if (arg === '--json') json = true;
    else if (arg === '--source' && argv[i + 1]) {
      source = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--source=')) {
      source = arg.slice('--source='.length);
    }
  }
  if (!beginOnly && !poll) {
    beginOnly = true;
  }
  return { beginOnly, poll, probeStream, json, source };
}

function maskCredential(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 8) return '***';
  return `${trimmed.slice(0, 4)}***${trimmed.slice(-3)}`;
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-dt-qr-'));
  try {
    const provider = new DingTalkPairingProvider({
      scope: { instanceId: 'qr-verify', dataDir: tmpDir },
      ...(flags.source ? { source: flags.source } : {}),
    });

    const session = await provider.beginPairing();
    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify({
          ok: true,
          phase: 'begin',
          channel: session.channel,
          verificationUri: session.verificationUri,
          userCode: session.userCode ?? null,
          expiresAt: new Date(session.expiresAt).toISOString(),
          intervalMs: session.intervalMs,
        })}\n`,
      );
    } else {
      process.stdout.write(
        [
          '=== DingTalk One-Click QR Bot Registration ===',
          `Verification URL : ${session.verificationUri}`,
          `User Code        : ${session.userCode ?? '(none)'}`,
          `Expires At       : ${new Date(session.expiresAt).toISOString()}`,
          `Poll Interval    : ${session.intervalMs}ms`,
          '',
        ].join('\n'),
      );
    }

    if (flags.beginOnly && !flags.poll) {
      return;
    }

    if (!flags.json) {
      process.stdout.write('Waiting for DingTalk mobile scan & confirmation...\n');
    }

    while (Date.now() < session.expiresAt) {
      await sleep(session.intervalMs);
      const polled = await provider.pollPairing(session.sessionId);
      if (polled.status === 'pending') continue;

      if (polled.status !== 'authorized' || !polled.config) {
        const msg = polled.error ?? `Pairing ended with status=${polled.status}`;
        if (flags.json) {
          process.stdout.write(`${JSON.stringify({ ok: false, phase: 'poll', status: polled.status, error: msg })}\n`);
        } else {
          process.stderr.write(`Pairing did not succeed (${polled.status}): ${msg}\n`);
        }
        process.exitCode = 1;
        return;
      }

      const clientId = String(polled.config.clientId ?? '');
      const clientSecret = String(polled.config.clientSecret ?? '');
      let probeSummary: Record<string, unknown> | undefined;

      if (flags.probeStream && clientId && clientSecret) {
        const apiClient = new DingTalkApiClient(
          resolveDingTalkConfig({
            clientId,
            clientSecret,
            dataDir: tmpDir,
          }),
        );
        const tokenProbe = await apiClient.probeCredentials();
        let streamOpenOk = false;
        let streamEndpointHost: string | null = null;
        let streamOpenError: string | null = null;
        if (tokenProbe.ok) {
          try {
            const opened = await apiClient.openStreamConnection();
            streamOpenOk = true;
            streamEndpointHost = new URL(opened.endpoint).host;
          } catch (err: unknown) {
            streamOpenError = err instanceof Error ? err.message : String(err);
          }
        }
        probeSummary = {
          tokenOk: tokenProbe.ok,
          tokenLatencyMs: tokenProbe.latencyMs ?? null,
          tokenError: tokenProbe.error ?? null,
          streamOpenOk,
          streamEndpointHost,
          streamOpenError,
        };
      }

      if (flags.json) {
        process.stdout.write(
          `${JSON.stringify({
            ok: true,
            phase: 'authorized',
            clientId: maskCredential(clientId),
            hasClientSecret: clientSecret.length > 0,
            ...(probeSummary ? { probe: probeSummary } : {}),
          })}\n`,
        );
      } else {
        process.stdout.write(
          [
            'Authorization succeeded!',
            `Client ID     : ${maskCredential(clientId)}`,
            `Client Secret : [REDACTED, len=${clientSecret.length}]`,
            ...(probeSummary ? [`Stream Probe  : ${JSON.stringify(probeSummary)}`] : []),
            '',
          ].join('\n'),
        );
      }
      return;
    }

    process.stderr.write('Pairing session expired before confirmation.\n');
    process.exitCode = 1;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
