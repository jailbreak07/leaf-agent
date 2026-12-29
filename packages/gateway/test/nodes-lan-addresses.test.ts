import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { describe, it } from 'node:test';
import { postJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

function ipv4(address: string, internal = false): os.NetworkInterfaceInfo[] {
  return [{ address, family: 'IPv4', internal, cidr: null, netmask: '255.255.255.0', mac: '00:00:00:00:00:00' }];
}

async function setupStack() {
  const dir = makeTmpDir('leaf-nodes-lan-');
  const stack = await startGatewayStack({
    dir,
    gatewayOptions: {
      authPassphrase: null,
      requireAuth: false,
      env: { ...process.env, LEAF_DATA_DIR: dir },
    },
  });
  return {
    ...stack,
    cleanup: async () => {
      await stack.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('GET /api/nodes & POST /api/nodes/lan-config lanAddresses filtering and ranking', () => {
  it('excludes public routable IPv4s (including boundary ranges) and includes RFC1918 + Tailscale RFC6598 CGNAT', async (t) => {
    const stack = await setupStack();
    t.after(stack.cleanup);

    t.mock.method(os, 'networkInterfaces', () => ({
      lo: ipv4('127.0.0.1', true),
      eth0: [
        ...ipv4('85.155.178.170'),
        ...ipv4('172.15.255.254'),
        ...ipv4('172.32.0.1'),
        ...ipv4('100.63.255.254'),
        ...ipv4('100.128.0.1'),
        ...ipv4('192.167.1.1'),
        ...ipv4('192.169.1.1'),
        ...ipv4('8.8.8.8'),
        ...ipv4('169.254.10.20'),
      ],
      en0: ipv4('192.168.1.42'),
      wlan0: ipv4('10.20.30.40'),
      'Wi-Fi': ipv4('172.16.5.6'),
      Ethernet: ipv4('172.31.254.1'),
      tailscale0: ipv4('100.64.0.1'),
      utun4: ipv4('100.127.255.254'),
      wg0: ipv4('10.200.0.1'),
      docker0: ipv4('172.17.0.1'),
    }));

    const getRes = await fetch(`${stack.baseUrl}/api/nodes`);
    assert.equal(getRes.status, 200);
    const getBody = (await getRes.json()) as { network: { lanAddresses: string[] } };
    assert.deepEqual(getBody.network.lanAddresses, [
      // Rank 0: physical private LAN (RFC1918)
      '10.20.30.40',
      '172.16.5.6',
      '172.31.254.1',
      '192.168.1.42',
      // Rank 2: encrypted mesh (Tailscale CGNAT / WireGuard / utun)
      '10.200.0.1',
      '100.127.255.254',
      '100.64.0.1',
      // Rank 3: local container bridge
      '172.17.0.1',
    ]);

    // POST /api/nodes/lan-config must apply the exact same filter
    const postRes = await postJson<{ ok: boolean; lanAddresses: string[] }>(`${stack.baseUrl}/api/nodes/lan-config`, {
      enabled: true,
      passphrase: 'lan-pairing-test-passphrase-2026',
    });
    assert.equal(postRes.status, 200);
    assert.deepEqual(postRes.body.lanAddresses, getBody.network.lanAddresses);
  });

  it('on a VPS with public eth0 + Tailscale + Docker, never leaks public IP and ranks Tailscale above Docker', async (t) => {
    const stack = await setupStack();
    t.after(stack.cleanup);

    t.mock.method(os, 'networkInterfaces', () => ({
      eth0: ipv4('85.155.178.170'),
      tailscale0: ipv4('100.100.10.5'),
      docker0: ipv4('172.17.0.1'),
    }));

    const res = await fetch(`${stack.baseUrl}/api/nodes`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { network: { lanAddresses: string[] } };
    assert.deepEqual(body.network.lanAddresses, ['100.100.10.5', '172.17.0.1']);
  });

  it('returns empty lanAddresses when host only has public IPv4 and loopback', async (t) => {
    const stack = await setupStack();
    t.after(stack.cleanup);

    t.mock.method(os, 'networkInterfaces', () => ({
      lo: ipv4('127.0.0.1', true),
      eth0: ipv4('85.155.178.170'),
    }));

    const res = await fetch(`${stack.baseUrl}/api/nodes`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { network: { lanAddresses: string[] } };
    assert.deepEqual(body.network.lanAddresses, []);
  });
});
