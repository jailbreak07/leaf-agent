import type { CanonicalCliCatalogId } from '../../../../node/src/index.ts';
import type { RouteRequest } from '../context.ts';

export type CliOnboardingActionKind = 'install' | 'login';
export type CliOnboardingActionStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';
export type CliReauthMode = 'device_auth' | 'browser_url' | 'manual_code' | 'terminal_command';
export type ClientLocality = 'local' | 'remote';

export interface CliOnboardingActionJob {
  readonly jobId: string;
  readonly cliId: CanonicalCliCatalogId;
  readonly action: CliOnboardingActionKind;
  readonly status: CliOnboardingActionStatus;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly finishedAt: string | null;
  readonly exitCode: number | null;
  readonly message: string;
  readonly outputTail: readonly string[];
  readonly fallbackCommand: string;
  readonly authUrl: string | null;
  readonly deviceCode: string | null;
  readonly awaitingInput?: boolean;
  readonly loopbackRedirect?: boolean;
  readonly loopbackBlocked?: boolean;
  readonly reauthMode?: CliReauthMode;
  readonly clientLocality?: ClientLocality;
  readonly nodeId?: string;
  readonly slotId?: string;
  readonly authCleared?: boolean;
  readonly slotStatus?: string;
  readonly processesRecycled?: number;
  readonly reauthEpoch?: number;
}

export interface CliOnboardingActionCommandSpec {
  readonly cliId: CanonicalCliCatalogId;
  readonly action: CliOnboardingActionKind;
  readonly displayName: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly fallbackCommand: string;
  readonly envAdditions?: Readonly<Record<string, string>>;
  readonly envUnset?: readonly string[];
  readonly acceptsStdinInput?: boolean;
  readonly windowsVerbatimArguments?: boolean;
  readonly timeoutMs: number;
}

export interface CliOnboardingActionRunCallbacks {
  readonly onOutput: (chunk: string) => void;
  readonly onFinish: (outcome: { ok: boolean; exitCode: number | null; message?: string }) => void;
}

export interface CliOnboardingActionRunnerHandle {
  readonly cancel: () => void | Promise<void>;
  readonly exited?: Promise<void>;
  readonly submitInput?: (input: string) => boolean;
}

export type GatewayCliOnboardingActionRunner = (
  spec: CliOnboardingActionCommandSpec,
  opts: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly signal: AbortSignal;
  },
  callbacks: CliOnboardingActionRunCallbacks,
) => CliOnboardingActionRunnerHandle | Promise<CliOnboardingActionRunnerHandle>;

export interface NpmGlobalInstallPrefixPlan {
  readonly npmConfigPrefix: string | null;
  readonly npmConfigCache: string | null;
  readonly binDir: string | null;
  readonly ensureDirs: readonly string[];
}

export type CliOnboardingPostSuccessOutcome = {
  readonly authCleared?: boolean;
  readonly slotStatus?: string;
  readonly processesRecycled?: number;
  readonly reauthEpoch?: number;
  readonly messageSuffix?: string;
};

export interface StartCliOnboardingActionJobOptions {
  readonly ctx: RouteRequest['ctx'];
  readonly cliId: CanonicalCliCatalogId;
  readonly action: CliOnboardingActionKind;
  readonly workspaceDir?: string;
  readonly deviceAuth?: boolean;
  readonly clientLocality?: ClientLocality;
  readonly reauthMode?: CliReauthMode;
  readonly nodeId?: string;
  readonly slotId?: string;
  readonly envAdditions?: Readonly<Record<string, string>>;
  readonly envUnset?: readonly string[];
  readonly onSucceeded?: () =>
    | CliOnboardingPostSuccessOutcome
    | void
    | Promise<CliOnboardingPostSuccessOutcome | void>;
  readonly onSettled?: () => void | Promise<void>;
}

export type SubmitCliOnboardingActionInputResult =
  | { readonly ok: true; readonly job: CliOnboardingActionJob }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly error: string };

export const CLI_INSTALL_ACTION_TIMEOUT_MS = 180_000;
export const CLI_LOGIN_ACTION_TIMEOUT_MS = 180_000;
export const MAX_OUTPUT_LINES = 40;
export const MAX_OUTPUT_LINE_CHARS = 240;
export const MAX_RAW_LINE_BUFFER_CHARS = 4_096;
export const MAX_SAFE_AUTH_URL_CHARS = 4_096;
export const MAX_ACTION_INPUT_CHARS = 4_096;
export const MAX_RETAINED_JOBS = 24;
