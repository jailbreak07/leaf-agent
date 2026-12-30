// Public CLI template driver barrel. Domain implementations live under ./cli-template/.

export {
  BUILTIN_CLI_PROVIDER_SPECS,
  CLI_ARG_PROMPT_MAX_BYTES,
  CLI_TEMPLATE_CAPABILITIES,
  buildCliProviderArgs,
  renderCliArgsTemplate,
  resolveCliProviderBinEnvKeys,
  resolveCliProviderBinFromEnv,
  shouldPassCliTemplatePromptViaStdin,
  type CliOutputFormat,
  type CliPromptMode,
  type CliProviderArgsRequest,
  type CliProviderSpec,
} from './cli-template/spec-and-args.ts';
export { createCliTemplateLineAdapter } from './cli-template/line-adapter.ts';
export {
  TemplateCliDriver,
  createTemplateCliDriver,
  type TemplateCliDriverOptions,
} from './cli-template/driver.ts';
