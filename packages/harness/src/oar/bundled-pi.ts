import { resolveBundledPiEntrypoints } from '../../../platform/src/index.ts';

// Keep an explicit executable so OAR runs both its version probe and its
// session through the same execd launch wrapper, also in a staged desktop.
export function bundledPiCommand(socketPath?: string) {
  const entry = resolveBundledPiEntrypoints();
  if (!entry) throw new Error('Bundled Pi CLI unavailable');
  const { cli } = entry;
  const baseArgs: string[] = [];
  if (socketPath) {
    // Different Pi SDKs use different HTTP clients. Route only the reserved
    // loopback port 0 to the turn socket at the shared Node transport layer.
    // Neither a TCP listener nor outbound network access is needed in the child.
    const preload = `
      import { Socket } from 'node:net';
      const connect = Socket.prototype.connect;
      Socket.prototype.connect = function (...args) {
        const options = Array.isArray(args[0]) ? args[0][0] : args[0];
        if (options?.host === '127.0.0.1' && String(options.port) === '0') {
          const callback = Array.isArray(args[0]) ? args[0][1] : args[1];
          return connect.call(this, {path: ${JSON.stringify(socketPath)}}, callback);
        }
        return connect.apply(this, args);
      };
    `;
    baseArgs.push('--import', 'data:text/javascript;base64,' + Buffer.from(preload).toString('base64'));
  }
  return { bin: process.execPath, baseArgs: [...baseArgs, cli] };
}
