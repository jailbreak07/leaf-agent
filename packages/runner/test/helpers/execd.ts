import { fileURLToPath } from 'node:url';
import { createAdmissionController, createExecdDaemon, type ExecdDaemonOptions } from '../../../execd/src/index.ts';

const idlePsiPath = fileURLToPath(new URL('./idle-psi.txt', import.meta.url));

// Keep real admission and process lifecycles independent of shared-host pressure.
// Execd derives the Bash controller's PSI paths from the primary controller.
export function createTestExecdDaemon(options: ExecdDaemonOptions) {
  return createExecdDaemon({
    ...options,
    admission: options.admission ?? createAdmissionController({
      env: options.env,
      psiCpuPath: idlePsiPath,
      psiMemoryPath: idlePsiPath,
    }),
  });
}
