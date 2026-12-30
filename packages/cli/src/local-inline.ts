// Zero-config single-process inline runtime for `--mode local` (`npx leaf-agent` / `leaf up`):
// - Runs KernelServer + GatewayServer (via InProcessKernelBridge) + 0..1 inline Runner loop in one Node 24 process.
// - Still binds the OS-appropriate IPC endpoint (POSIX UDS / Windows Named Pipe) so `ctx` CLI and
//   the inline Runner (reusing normal connection-bound turn lease & disconnect handling) connect identically.
// - Auto-bootstraps a default local `root` actor on a fresh DB and probes available local CLI harnesses.
// Thin public barrel over cohesive domain submodules under `./local-inline/`.

export { resolveDefaultRootWorkDir } from '../../kernel/src/index.ts';

export {
  type InlineStartupHooks,
  type LocalInlineReadyInfo,
} from './local-inline/types.ts';

export {
  materializeDesktopBundledSkillsDir,
  syncBundledSkillsToDataDir,
} from './local-inline/skills-sync.ts';

export {
  buildEnrichedLocalInlinePath,
  buildLocalInlineEnv,
} from './local-inline/env.ts';

export {
  isAddrInUse,
  startGatewayWithPortProbe,
} from './local-inline/gateway-port.ts';

export {
  DEFAULT_INLINE_DISCOVERY_DELAY_MS,
  formatLocalReadyBanner,
} from './local-inline/discovery.ts';

export { startLocalInlineStack } from './local-inline/boot.ts';
