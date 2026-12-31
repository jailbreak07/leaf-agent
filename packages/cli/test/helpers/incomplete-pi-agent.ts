import { registerHooks } from 'node:module';

// Simulate a partial package with an existing RPC entry and no sibling cli.js.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@earendil-works/pi-coding-agent/rpc-entry') {
      return { url: import.meta.url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
