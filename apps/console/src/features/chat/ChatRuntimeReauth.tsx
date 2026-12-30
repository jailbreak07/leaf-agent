import { errorMessage } from "@/core/state/utils.ts";
import type { WireActor } from "@/core/protocol/types.ts";
import { reauthTarget, resumeActor } from "./chat-runtime-recovery.ts";
import { fetchRuntimePools, pickReauthTarget, useRuntimeReauth } from "@/data/runtime-reauth.ts";
import { RuntimeReauthDialog } from "@/ui/feedback/RuntimeReauthDialog.tsx";
import { useEffect, useRef, useState } from "react";

export default function ChatRuntimeReauth({ actor, reason, runtimeMode, fallbackModel, fetchImpl, onError, onRecovered, onClose }: {
	actor: WireActor; reason?: string | null; runtimeMode?: string | null; fallbackModel?: string | null; fetchImpl?: typeof fetch;
	onError: (msg: string) => void; onRecovered: () => void; onClose: () => void;
}) {
	const [locality, setLocality] = useState<"local" | "remote">("local");
	const [resumed, setResumed] = useState(false);
	const request = useRef<AbortSignal | null>(null);
	const reauth = useRuntimeReauth({ fetchImpl, locality, onSucceeded: async () => {
		const signal = request.current;
		if (!signal || signal.aborted) return;
		try { await resumeActor(actor.id, signal, fetchImpl); }
		catch (err) { if (!signal.aborted) onError(errorMessage(err, "请稍后重试")); return; }
		if (signal.aborted) return;
		setResumed(true);
		onRecovered();
	} });
	// Each mount belongs to one login attempt in the originating thread.
	useEffect(() => {
		const controller = new AbortController(), { signal } = controller;
		request.current = signal;
		void fetchRuntimePools(fetchImpl, signal).then(({ localNodeId, locality: loc, slots }) => {
			if (signal.aborted) return;
			const target = pickReauthTarget(slots, reauthTarget(actor, reason, runtimeMode, fallbackModel), localNodeId, loc);
			if (!target) return onError("未找到可原地重登的账号，请前往设置页检查。");
			setLocality(loc);
			void reauth.startReauth(target, loc);
		}).catch((err: unknown) => {
			if (!signal.aborted) onError(`读取账号状态失败：${errorMessage(err, "请稍后重试")}`);
		});
		return () => controller.abort();
	}, []);
	if (!reauth.activeSlot || (reauth.job?.status === "succeeded" && !resumed)) return null;
	return <RuntimeReauthDialog activeSlot={reauth.activeSlot} job={reauth.job} locality={locality} modalErr={reauth.modalErr} codeInput={reauth.codeInput} submitting={reauth.submitting} onCodeChange={reauth.setCodeInput} onSubmitCode={reauth.submitCode} onRetry={reauth.handleRetry} onClose={() => { reauth.closeModal(); onClose(); }} />;
}
