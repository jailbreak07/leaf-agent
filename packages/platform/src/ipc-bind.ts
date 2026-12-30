import { createRequire } from 'node:module';
export * from './ipc-bind/probes.ts';

const requireFromIpcBind = createRequire(import.meta.url);
const ipcBindModuleExtension = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
function loadServer(): typeof import('./ipc-bind/server.ts') {
  return requireFromIpcBind(`./ipc-bind/server${ipcBindModuleExtension}`) as typeof import('./ipc-bind/server.ts');
}
function loadHelpers(): typeof import('./ipc-bind/helpers.ts') {
  return requireFromIpcBind(`./ipc-bind/helpers${ipcBindModuleExtension}`) as typeof import('./ipc-bind/helpers.ts');
}

export function buildExcludedSharedDirs(env?: NodeJS.ProcessEnv, targetPath?: string): Set<string> {
  return loadHelpers().buildExcludedSharedDirs(env, targetPath);
}
export async function bindIpcServer(
  server: import('node:net').Server,
  opts: import('./ipc-bind/probes.ts').BindIpcServerOptions,
): Promise<import('./ipc-bind/probes.ts').BoundIpcHandle> {
  return loadServer().bindIpcServer(server, opts);
}
