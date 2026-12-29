import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, Copy, ExternalLink, Link2, Loader2 } from "lucide-react";
import { ApiError } from "@/core/protocol/types.ts";
import { apiFetch } from "@/data/api.ts";
import { errorMessage } from "@/core/state/utils.ts";
import { Button } from "@/ui/primitives/Button.tsx";

const platforms = [
	{ id: "feishu", name: "飞书", title: "扫码一键接入飞书", description: "用飞书手机端扫码即可自动创建并连接专属机器人，免填 App ID 与回调地址。" },
	{ id: "dingtalk", name: "钉钉", title: "扫码一键接入钉钉", description: "用钉钉手机端扫码即可自动创建并连接 Stream 机器人，免配公网回调与繁琐权限。" },
];

export type OwnerPairing = { required?: boolean; paired?: boolean; command?: string };
type PairingSession = {
	sessionId: string;
	verificationUri: string;
	userCode?: string;
	expiresAt: number;
	intervalMs: number;
};
type PairingState =
	| { status: "idle" | "expired" }
	| { status: "connected"; claim?: OwnerPairing | null }
	| { status: "pending"; session?: PairingSession }
	| { status: "error"; message: string };
type PollReply = { pairing?: { status: "pending" | "authorized" | "expired" | "denied" | "error"; error?: string; channel?: { pairing?: OwnerPairing | null } } };

export function PairingCommand({ channelId, command }: { channelId: string; command?: string }) {
	const [copied, setCopied] = useState<boolean | null>(null);
	if (!command) return <p role="status" className="text-caption text-warn-ink">待配对</p>;
	return <div className="rounded-lg border border-accent/30 bg-selected/40 p-3.5" data-settings-channel-pairing={channelId}>
		<div className="flex items-center gap-2 text-meta font-medium text-ink"><Link2 className="size-3.5 text-accent" aria-hidden="true" /><span>还差最后一步：在聊天窗口发送配对指令</span></div>
		<p className="mt-1 text-caption text-muted">打开刚创建的机器人私聊窗口，粘贴发送下方配对指令即可完成本人认领。</p>
		<div className="mt-2 flex flex-wrap items-center gap-2"><code className="min-w-0 flex-auto rounded-md border border-rule bg-sheet px-2.5 py-1.5 font-mono text-caption break-all text-ink">{command}</code>
			<Button size="sm" variant="secondary" data-settings-channel-copy={channelId} onClick={async () => {
				try { await navigator.clipboard.writeText(command); setCopied(true); }
				catch { setCopied(false); }
			}}>
				{copied ? <><Check className="size-3.5" aria-hidden="true" />已复制指令</> : <><Copy className="size-3.5" aria-hidden="true" />复制配对指令</>}
			</Button>
		</div>
		{copied === false && <p role="alert" className="mt-1 text-caption text-danger-ink">复制配对指令失败，请手动复制。</p>}
	</div>;
}

function PairingQr({ name, value }: { name: string; value?: string }) {
	const [svg, setSvg] = useState<string | null>(null);
	useEffect(() => {
		if (!value) return;
		let alive = true;
		async function renderQr(uri: string) {
			try {
				const { default: qrcode } = await import("qrcode-generator");
				if (!alive) return;
				const code = qrcode(0, "M");
				code.addData(uri, "Byte");
				code.make();
				setSvg(code.createSvgTag({ cellSize: 4, margin: 4, scalable: true }));
			} catch {
				// The authorization link remains usable if the QR chunk fails to load.
				if (alive) setSvg("");
			}
		}
		void renderQr(value);
		return () => { alive = false; };
	}, [value]);
	if (svg === "") return null;
	if (!svg) return <div role="status" aria-label={`${name}授权二维码加载中`} className="grid size-48 max-w-full place-items-center rounded-lg bg-sheet shadow-xs">
		<Loader2 aria-hidden="true" className="size-5 animate-spin text-muted motion-reduce:animate-none" />
	</div>;
	return <img src={`data:image/svg+xml,${encodeURIComponent(svg)}`} alt={`${name}授权二维码`} data-pairing-qr="" style={{ backgroundColor: "white" }} className="size-48 max-w-full rounded-lg p-2 shadow-xs" />;
}

interface PairingPanelProps {
	channelId?: string;
	displayName?: string;
	description?: string;
	fetchImpl?: typeof fetch;
	onboarding?: boolean;
	onConnected?: () => void | Promise<void>;
	initialConnected?: boolean;
}

export default function ChannelPairingPanel({ channelId = "feishu", displayName, description, fetchImpl, onboarding, onConnected, initialConnected }: PairingPanelProps) {
	const [selected, setSelected] = useState(channelId);
	const completed = useRef(new Map<string, PairingState>());
	const platform = platforms.find(({ id }) => id === selected);
	const title = platform?.title ?? "扫码一键配对";
	const name = platform?.name ?? displayName ?? selected;
	const [state, setState] = useState<PairingState>({ status: initialConnected ? "connected" : "idle" });
	const panelRef = useRef<HTMLDivElement>(null);
	const controllerRef = useRef<AbortController | null>(null);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const stop = useCallback(() => {
		controllerRef.current?.abort();
		controllerRef.current = null;
		if (timerRef.current !== null) clearTimeout(timerRef.current);
		timerRef.current = null;
	}, []);
	useLayoutEffect(() => stop, [stop]);

	const pending = state.status === "pending";
	const session = pending ? state.session : undefined;
	useLayoutEffect(() => {
		if (pending) panelRef.current?.scrollIntoView?.({ block: "nearest" });
	}, [pending, session]);

	const cancel = () => {
		stop();
		setState({ status: "idle" });
	};
	const begin = async (id: string) => {
		if (pending && selected === id) return;
		stop();
		setSelected(id);
		// Revisiting an authorized channel must not register another bot.
		const result = completed.current.get(id);
		if (result) { setState(result); return; }
		const endpoint = `/api/settings/channels/${encodeURIComponent(id)}/pairing`;
		const label = platforms.find(platform => platform.id === id)?.name ?? displayName ?? id;
		const failure = `连接${label}失败，请重试`;
		const controller = new AbortController();
		controllerRef.current = controller;
		const { signal } = controller;
		setState({ status: "pending" });

		function schedule(session: PairingSession) {
			const remaining = session.expiresAt - Date.now();
			if (remaining <= 0) {
				setState({ status: "expired" });
				return;
			}
			timerRef.current = setTimeout(() => void poll(session), Math.min(remaining, Math.max(500, session.intervalMs)));
		}

		async function poll(session: PairingSession) {
			if (signal.aborted) return;
			if (Date.now() >= session.expiresAt) {
				setState({ status: "expired" });
				return;
			}
			try {
				const { pairing } = await apiFetch<PollReply>(endpoint, {
					method: "POST", body: { action: "poll", sessionId: session.sessionId }, signal, fetchImpl,
				});
				if (signal.aborted) return;
				if (pairing?.status === "authorized") {
					const done = { status: "connected", claim: pairing.channel?.pairing } as const;
					completed.current.set(id, done);
					setState(done);
					await onConnected?.();
				} else if (pairing?.status === "expired" || pairing?.status === "denied") {
					setState({ status: "expired" });
				} else if (pairing?.status === "error") {
					setState({ status: "error", message: pairing.error || failure });
				} else {
					schedule(session);
				}
			} catch (error) {
				if (signal.aborted) return;
				if (error instanceof ApiError && error.status === 410) setState({ status: "expired" });
				else setState({ status: "error", message: errorMessage(error, failure) });
			}
		}

		try {
			const { pairing } = await apiFetch<{ pairing?: PairingSession }>(endpoint, {
				method: "POST", body: { action: "begin" }, signal, fetchImpl,
			});
			if (signal.aborted) return;
			if (!pairing?.sessionId || !pairing.verificationUri || !Number.isFinite(pairing.expiresAt) || !Number.isFinite(pairing.intervalMs)) {
				throw new Error(`${label}没有返回有效的授权会话`);
			}
			setState({ status: "pending", session: pairing });
			schedule(pairing);
		} catch (error) {
			if (!signal.aborted) setState({ status: "error", message: errorMessage(error, `暂时无法发起${label}扫码，请稍后重试`) });
		}
	};

	const claim = state.status === "connected" ? state.claim : null;
	return <div ref={panelRef} className="scroll-my-4 space-y-3" data-pairing-panel={selected}>
		<div className="flex flex-wrap items-center justify-between gap-3">
			{onboarding ? (
				<div className="inline-flex gap-0.5 rounded-pill bg-well p-0.5" role="group" aria-label="消息通道">
					{platforms.map(({ id, name }) => <button key={id} type="button" aria-pressed={state.status !== "idle" && selected === id}
						className="h-8 cursor-pointer rounded-pill px-5 text-caption text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-focus aria-pressed:bg-sheet aria-pressed:font-medium aria-pressed:text-ink aria-pressed:shadow-xs forced-colors:aria-pressed:outline"
						onClick={() => void begin(id)}>{name}</button>)}
				</div>
			) : (
				<div className="min-w-48 flex-1">
					<p className="text-meta font-medium text-ink">{title}</p>
					{state.status !== "connected" && <p className="mt-1 text-caption text-muted">{platform?.description ?? description}</p>}
				</div>
			)}
			{state.status === "expired" && <p role="status" className="text-caption text-warn-ink">二维码已过期</p>}
			{state.status !== "connected" && (!onboarding || state.status !== "idle") && (
				<Button size="sm" variant={pending || onboarding ? "secondary" : "primary"} onClick={pending ? cancel : () => void begin(selected)}
					data-pairing-begin={pending ? undefined : selected} data-pairing-cancel={pending ? selected : undefined}>
					{pending ? "取消" : state.status === "expired" ? "重新生成二维码" : state.status === "error" ? "重新连接" : title}
				</Button>
			)}
		</div>
		{pending && <div className="flex flex-wrap items-center gap-4 rounded-lg border border-rule bg-well/30 p-3" data-pairing-pending={selected}>
			<PairingQr key={session?.sessionId} name={name} value={session?.verificationUri} />
			{session && <div className="min-w-48 flex-1 space-y-2">
				<p role="status" className="text-meta font-medium text-ink">等待手机{name}确认…</p>
				{session.userCode && <code className="block text-meta text-ink">{session.userCode}</code>}
				<a className="inline-flex items-center gap-1.5 text-caption text-accent underline-offset-2 hover:underline"
					href={session.verificationUri} target="_blank" rel="noreferrer">
					在浏览器打开授权页<ExternalLink className="size-3.5" aria-hidden="true" />
				</a>
			</div>}
		</div>}
		{state.status === "connected" && (claim?.required && !claim.paired
			? <PairingCommand key={selected} channelId={selected} command={claim.command} />
			: <p role="status" className="text-caption text-ok-ink">已连接 · 随时可在{name}发任务</p>)}
		{state.status === "error" && <p role="alert" className="text-caption text-danger-ink">{state.message}</p>}
	</div>;
}
