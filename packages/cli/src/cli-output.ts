import { redactSecrets } from '../../platform/src/index.ts';

export {
  DATA_DIR_HELP,
  NODE_USAGE,
  errorMessage,
  extractIssueBoundWorkDir,
  nonEmptyString,
  normalizeCliTextInput,
  parseJsonSafe,
  parseStrictCliArgs,
  parseStrictUint,
  stripUtf8Bom,
} from './cli-meta.ts';

export function cliErrorWriter(
  argv: string[],
  write: (chunk: string) => void = (chunk) => process.stderr.write(chunk),
) {
  return (chunk: string): void => {
    const clean = redactSecrets(chunk);
    const ddIdx = argv.indexOf('--');
    const flagSlice = ddIdx === -1 ? argv : argv.slice(0, ddIdx);
    write(
      flagSlice.includes('--json')
        ? `${JSON.stringify({ event: 'cli.error', ts: Date.now(), error: clean.trimEnd() })}\n`
        : clean,
    );
  };
}
