// Public HarnessDriverRegistry barrel. Domain implementations live under ./registry/.

export {
  extractEffectiveModelFromArgs,
  hasModelFlagArg,
  type ExtractedEffectiveModel,
} from '../contracts/driver.ts';
export {
  HarnessDriverRegistry,
  type DriverCapabilityEntry,
  type DriverResolveQuery,
  type ProviderBindingFactory,
  type RegisterBindingOptions,
  type RegisterDriverOptions,
  type RegistryBindingEntry,
} from './registry/driver-registry.ts';
export {
  createHarnessDriverRegistry,
  type CreateHarnessDriverRegistryOptions,
} from './registry/builtins.ts';
export {
  createHarnessDriverForPlan,
  resolveHarnessExecutionPlan,
  type CreateDriverForExecutionPlanOptions,
  type HarnessExecutionPlan,
  type HarnessExecutionRoute,
  type ResolveHarnessExecutionPlanInput,
} from './registry/execution-plan.ts';
