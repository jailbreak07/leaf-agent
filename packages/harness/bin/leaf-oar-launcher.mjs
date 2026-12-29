// OAR requires a shim-relative JS entry. The bridge selects the source or dist launcher.
import { pathToFileURL } from 'node:url';

const launcher = process.env.LEAF_OAR_LAUNCHER_PATH;
if (!launcher) throw new Error('Missing LEAF_OAR_LAUNCHER_PATH');
process.argv[1] = launcher;
await import(pathToFileURL(launcher).href);
