// Mutable turn resource ledger and slot credential turn writeback coordinator
// for Execd delegate RPC runs.

import {
	captureSlotCredentialTurn,
	computeSlotCredentialCombinedHash,
	createCredentialWritebackFailure,
	credentialWritebackResultFromError,
	hasFatalWritebackErrors,
	resolveSlotCredentialLockBase,
	withSlotCredentialLock,
	type CredentialWritebackFailure,
	type HarnessSessionKernel,
	type SeededHomeHandle,
	type SpawnedProcessHandle,
	type WritebackSlotCredentialsResult,
} from "../../../../../harness/src/index.ts";
import type { WorkerCapabilityProxy } from "../../../capability/ctx-proxy.ts";
import type { WorktreePorts } from "../../../sandbox/port-lease.ts";
import type { prepareControlledPi } from "../../controlled-pi.ts";
import type { PersistentCtxProxyForwarder } from "../../ctx-proxy-forwarder.ts";
import type { RetainedDelegateSession } from "../../persistent-pool.ts";
import {
	providerEnvPrefix,
	type DelegateCliSpec,
	type DelegateRunRequest,
} from "../../provider-registry.ts";

export interface DelegateTurnResources {
	seededHome: SeededHomeHandle | null;
	piConfig: Awaited<ReturnType<typeof prepareControlledPi>> | undefined;
	retainedEntry: RetainedDelegateSession | null;
	localPorts: WorktreePorts | undefined;
	retainSessionAfterTurn: boolean;
	checkedOutPoolEntry: RetainedDelegateSession | null;
	poolEntrySettled: boolean;
	checkedBackIn: boolean;
	activeRetentionKey: string | null;
	turnForwarder: PersistentCtxProxyForwarder | null;
	ownsNewForwarder: boolean;
	prevForwarderTarget: string | null;
	retargetedExistingForwarder: boolean;
	activeRetainedDaemonProxy: WorkerCapabilityProxy | null;
	newlyRetainedDaemonProxy: WorkerCapabilityProxy | null;
	getLastHandle: () => SpawnedProcessHandle | null;
	trackedChildPid: number | null;
	activeSession: HarnessSessionKernel | null;
}

export function createDelegateTurnResources(): DelegateTurnResources {
	return {
		seededHome: null,
		piConfig: undefined,
		retainedEntry: null,
		localPorts: undefined,
		retainSessionAfterTurn: false,
		checkedOutPoolEntry: null,
		poolEntrySettled: false,
		checkedBackIn: false,
		activeRetentionKey: null,
		turnForwarder: null,
		ownsNewForwarder: false,
		prevForwarderTarget: null,
		retargetedExistingForwarder: false,
		activeRetainedDaemonProxy: null,
		newlyRetainedDaemonProxy: null,
		getLastHandle: () => null,
		trackedChildPid: null,
		activeSession: null,
	};
}

export interface DelegateCredentialTurnManager {
	readonly seedHomeDir: string | undefined;
	readonly hasCredentials: boolean;
	withCredentials<T>(run: () => T | Promise<T>): Promise<T>;
	computeCombinedHash(): string | null;
	captureForHome(actorHomeDir: string): void;
	setEventEmitter(emitFailure: (failure: CredentialWritebackFailure) => void): void;
	setFailureStateMarker(markFailure: () => void): void;
	finish(seededHome: SeededHomeHandle | null): Promise<void>;
	settleFailure(seededHome: SeededHomeHandle | null): Promise<void>;
	getWritten(): boolean;
	getResult(): WritebackSlotCredentialsResult | undefined;
	getFailure(): CredentialWritebackFailure | undefined;
}

export function createDelegateCredentialTurnManager(opts: {
	baseEnv: NodeJS.ProcessEnv;
	mergedEnv: NodeJS.ProcessEnv;
	spec: DelegateCliSpec;
	req: DelegateRunRequest;
}): DelegateCredentialTurnManager {
	const { baseEnv, mergedEnv, spec, req } = opts;
	const seedHomeDir = req.controlledPi
		? undefined
		: req.seedHomeDir?.trim() || mergedEnv[`${providerEnvPrefix(req.provider)}_SEED_HOME`]?.trim();
	const credentials = seedHomeDir
		? {
				seedHomeDir,
				slotId: req.runtimeId?.trim() || spec.provider,
				dbPath: resolveSlotCredentialLockBase({ env: baseEnv, seedHomeDir }),
				agentType: spec.provider,
				env: baseEnv,
				credentialSyncPaths: req.credentialSyncPaths,
			}
		: null;

	let writeback: ReturnType<typeof captureSlotCredentialTurn> | undefined;
	let credentialsWritten = false;
	let credentialWritebackResult: WritebackSlotCredentialsResult | undefined;
	let credentialWritebackFailure: CredentialWritebackFailure | undefined;
	let emitCredentialWritebackEvent: ((failure: CredentialWritebackFailure) => void) | null = null;
	let credentialWritebackEventEmitted = false;
	let markCredentialWritebackFailureOnState: () => void = () => {};

	const runCredentialWriteback = async (
		publish: ReturnType<typeof captureSlotCredentialTurn>,
	): Promise<WritebackSlotCredentialsResult> => {
		return await publish().catch(credentialWritebackResultFromError);
	};

	return {
		seedHomeDir,
		hasCredentials: credentials !== null,
		async withCredentials<T>(run: () => T | Promise<T>): Promise<T> {
			return credentials ? withSlotCredentialLock(credentials.dbPath, credentials.slotId, run) : run();
		},
		computeCombinedHash(): string | null {
			return credentials ? computeSlotCredentialCombinedHash(credentials.seedHomeDir, credentials) : null;
		},
		captureForHome(actorHomeDir: string): void {
			if (!credentials) return;
			writeback = captureSlotCredentialTurn({ ...credentials, actorHomeDir });
		},
		setEventEmitter(emitFailure: (failure: CredentialWritebackFailure) => void): void {
			emitCredentialWritebackEvent = emitFailure;
		},
		setFailureStateMarker(markFailure: () => void): void {
			markCredentialWritebackFailureOnState = markFailure;
		},
		async finish(seededHome: SeededHomeHandle | null): Promise<void> {
			if (!writeback) return;
			const publish = writeback;
			writeback = undefined;
			const results = [await runCredentialWriteback(publish)];
			if (hasFatalWritebackErrors(results[0])) results.push(await runCredentialWriteback(publish));
			const last = results[results.length - 1]!;
			const writtenFiles = [...new Set(results.flatMap((result) => result.writtenFiles))];
			credentialWritebackResult = {
				writtenFiles,
				skippedFiles: last.skippedFiles,
				errors: last.errors,
			};
			credentialsWritten ||= writtenFiles.length > 0;
			if (hasFatalWritebackErrors(credentialWritebackResult)) {
				credentialWritebackFailure = createCredentialWritebackFailure(credentialWritebackResult, results.length);
				seededHome?.retainCredentialWritebackFailure?.(credentialWritebackResult, results.length);
				markCredentialWritebackFailureOnState();
			}
		},
		async settleFailure(seededHome: SeededHomeHandle | null): Promise<void> {
			if (!credentialWritebackFailure) return;
			if (seededHome) {
				// Quarantine the HOME before returning the RPC result so the returned metadata and
				// stream event contain the durable path. Cleanup is idempotent afterwards.
				await seededHome.cleanup().catch(() => {});
				if (seededHome.credentialWritebackFailure) {
					credentialWritebackFailure = seededHome.credentialWritebackFailure;
				}
			}
			if (!credentialWritebackEventEmitted) {
				credentialWritebackEventEmitted = true;
				if (emitCredentialWritebackEvent) emitCredentialWritebackEvent(credentialWritebackFailure);
				else req.onEvent?.({ type: "credential_writeback", failure: credentialWritebackFailure, ts: Date.now() });
			}
		},
		getWritten: () => credentialsWritten,
		getResult: () => credentialWritebackResult,
		getFailure: () => credentialWritebackFailure,
	};
}
