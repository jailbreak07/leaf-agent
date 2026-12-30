import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, MessageCircle, RefreshCw } from "lucide-react";
import { apiFetch } from "@/data/api.ts";
import { errorMessage } from "@/core/state/utils.ts";
import { Badge } from "@/ui/primitives/Badge.tsx";
import { Button } from "@/ui/primitives/Button.tsx";
import ChannelPairingPanel, { type OwnerPairing, PairingCommand } from "./FeishuPairingPanel.tsx";

type ChannelField = { key: string; label: string; kind: "text" | "secret" | "select" | "boolean" | "url"; required?: boolean; placeholder?: string; options?: readonly string[]; defaultValue?: string | boolean };
type Channel = {
	id: string; displayName?: string; name?: string; description?: string; capabilities?: { deviceSetup?: boolean };
	configFields?: readonly ChannelField[]; fields?: readonly ChannelField[];
	configured?: boolean; enabled?: boolean; config?: Record<string, unknown>; redactedConfig?: { fields?: Record<string, unknown> };
	health?: { ok?: boolean; status?: string }; pairing?: OwnerPairing | null;
};
type ChannelsResponse = { ok?: boolean; channels?: Channel[] };
type Props = { cardCls: string; fetchImpl?: typeof fetch };
type FormValue = string | boolean;

function channelOptionLabel(field: ChannelField, option: string): string {
	return field.key.trim().toLowerCase() === "transport" && option.trim().toLowerCase() === "ws" ? "长连接" : option;
}

function channelHealthy(channel: Channel) {
	return channel.health?.ok === true || channel.health?.status === "ready";
}

function channelStatus(channel: Channel): { label: string; tone: "ok" | "warn" | "danger" | "neutral" } {
	const paired = channel.pairing?.required !== true || channel.pairing.paired === true;
	const healthy = channelHealthy(channel);
	if (channel.configured && paired && healthy) return { label: "已连接", tone: "ok" };
	if (channel.configured && channel.pairing?.required && !channel.pairing.paired) return { label: "待配对", tone: "warn" };
	if (channel.configured && channel.health && !healthy) return { label: "连接异常", tone: "danger" };
	return { label: "未绑定", tone: "neutral" };
}

function initialValues(channel: Channel): Record<string, FormValue> {
	const fields = channel.configFields ?? channel.fields ?? [];
	const config = channel.config ?? channel.redactedConfig?.fields ?? {};
	return Object.fromEntries(fields.map((field) => {
		const value = config[field.key] ?? field.defaultValue ?? (field.kind === "boolean" ? false : "");
		return [field.key, typeof value === "boolean" ? value : String(value ?? "")];
	}));
}

function ChannelCard({ channel, cardCls, fetchImpl, onRefresh }: { channel: Channel; cardCls: string; fetchImpl?: typeof fetch; onRefresh: () => Promise<void> }) {
	const fields = channel.configFields ?? channel.fields ?? [];
	const [values, setValues] = useState<Record<string, FormValue>>(() => initialValues(channel));
	const [saving, setSaving] = useState(false), [removing, setRemoving] = useState(false), [confirmRemove, setConfirmRemove] = useState(false);
	const [manualOpen, setManualOpen] = useState(false);
	const [feedback, setFeedback] = useState<{ text: string; tone: "ok" | "danger" } | null>(null);
	const status = channelStatus(channel), configured = channel.configured === true;
	useEffect(() => setValues(initialValues(channel)), [channel]);
	const updateValue = (key: string, value: FormValue) => setValues((previous) => ({ ...previous, [key]: value }));
	const save = async () => {
		setSaving(true); setFeedback(null);
		try {
			const config = Object.fromEntries(fields.flatMap((field) => {
				const value = values[field.key];
				if (field.kind === "secret" && (value === undefined || String(value).trim() === "")) return [];
				return [[field.key, field.kind === "boolean" ? Boolean(value) : String(value ?? "").trim()]];
			}));
			const result = await apiFetch<{ channel?: Channel }>(`/api/settings/channels/${encodeURIComponent(channel.id)}`, { method: "PUT", body: { config }, fetchImpl });
			setFeedback({ text: result.channel?.pairing?.required && !result.channel.pairing.paired ? "凭据验证通过，长连接已启动，请发送配对指令完成认领。" : "消息通道已连接生效。", tone: "ok" });
			await onRefresh();
		} catch (error) { setFeedback({ text: errorMessage(error, "凭据校验未通过，请核对 App ID、密钥与机器人长连接开关。"), tone: "danger" }); }
		finally { setSaving(false); }
	};
	const disconnect = async () => {
		setRemoving(true); setFeedback(null);
		try {
			await apiFetch(`/api/settings/channels/${encodeURIComponent(channel.id)}`, { method: "DELETE", fetchImpl });
			setConfirmRemove(false); setFeedback({ text: "已解除通道绑定并清除本地凭据。", tone: "ok" }); await onRefresh();
		} catch (error) { setFeedback({ text: errorMessage(error, "解除绑定未完成，请稍后重试。"), tone: "danger" }); }
		finally { setRemoving(false); }
	};
	const needsClaim = configured && channel.pairing?.required && !channel.pairing.paired;
	const connected = configured && channelHealthy(channel);
	const deviceSetup = channel.capabilities?.deviceSetup === true;
	const displayName = channel.displayName ?? channel.name ?? channel.id;
	return <article className={cardCls} data-settings-channel={channel.id}>
		<header className="flex flex-wrap items-start justify-between gap-3 border-b border-rule px-5 py-4 max-md:px-4">
			<div className="flex min-w-0 items-start gap-2.5"><MessageCircle className="mt-0.5 size-4 shrink-0 text-muted" aria-hidden="true" /><div className="min-w-0">
				<div className="flex flex-wrap items-center gap-2"><h3 className="text-meta font-semibold text-ink">{displayName}</h3><Badge tone={status.tone}>{status.label}</Badge></div>
				{(!deviceSetup || needsClaim) && channel.description && <p className="mt-1 text-caption text-muted">{channel.description}</p>}
			</div></div>
			{configured && !confirmRemove && <Button size="sm" variant="ghost" onClick={() => setConfirmRemove(true)} data-settings-channel-unbind={channel.id}>解除绑定</Button>}
			{configured && confirmRemove && <div className="flex items-center gap-1.5"><Button size="sm" variant="danger" loading={removing} onClick={() => void disconnect()} data-settings-channel-confirm-unbind={channel.id}>确认解绑</Button><Button size="sm" variant="ghost" disabled={removing} onClick={() => setConfirmRemove(false)}>取消</Button></div>}
		</header>
		<div className="space-y-4 px-5 py-4 max-md:px-4">
			{needsClaim ? <PairingCommand channelId={channel.id} command={channel.pairing?.command} /> : deviceSetup && (
				<ChannelPairingPanel key={String(connected)} channelId={channel.id} displayName={displayName} description={channel.description}
					fetchImpl={fetchImpl} initialConnected={connected} onConnected={onRefresh} />
			)}
			{fields.length > 0 && <div className={deviceSetup ? "rounded-lg border border-rule" : undefined}>
				{deviceSetup && <button type="button" aria-expanded={manualOpen} data-settings-channel-manual={channel.id}
					onClick={() => setManualOpen(!manualOpen)}
					className="group flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg px-3.5 py-3 text-caption font-medium text-ink select-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-focus">
					手动填写凭据
					<ChevronDown className="size-4 shrink-0 text-muted transition-transform duration-150 group-aria-expanded:rotate-180" aria-hidden="true" />
				</button>}
				<form hidden={deviceSetup && !manualOpen} className={deviceSetup ? "space-y-3 border-t border-rule px-3.5 py-3.5" : "space-y-3"} onSubmit={(event) => { event.preventDefault(); void save(); }}>
					{fields.map((field) => {
						const value = values[field.key] ?? "";
						const savedSecret = configured && field.kind === "secret";
						return <label key={field.key} className="block space-y-1.5"><span className="block text-caption font-medium text-ink-2">{field.label}{field.required && <span className="text-danger-ink"> *</span>}</span>
							{field.kind === "select" ? <select value={String(value)} onChange={(event) => updateValue(field.key, event.target.value)} className="h-9 w-full rounded-lg border border-input-edge bg-input-surface px-3 text-caption text-ink focus-visible:outline-2 focus-visible:outline-focus">
								{(field.options ?? []).map((option) => <option key={option} value={option} className="bg-sheet text-ink">{channelOptionLabel(field, option)}</option>)}
							</select>
							: field.kind === "boolean" ? <input type="checkbox" checked={Boolean(value)} onChange={(event) => updateValue(field.key, event.target.checked)} />
							: <input type={field.kind === "secret" ? "password" : field.kind === "url" ? "url" : "text"} value={savedSecret && value === "" ? "" : String(value)}
								onChange={(event) => updateValue(field.key, event.target.value)} placeholder={savedSecret ? "已保存密钥，留空则保持不变" : field.placeholder}
								className="h-9 w-full rounded-lg border border-input-edge bg-input-surface px-3 text-caption text-ink shadow-xs focus-visible:outline-2 focus-visible:outline-focus" />}
						</label>;
					})}
					<div className="flex flex-wrap items-center justify-between gap-3 border-t border-rule pt-3">
						<span className="text-caption text-muted">{feedback && <span role="status" className={feedback.tone === "danger" ? "text-danger-ink" : "text-ok-ink"}>{feedback.text}</span>}</span>
						<Button type="submit" size="sm" variant="primary" loading={saving} data-settings-channel-save={channel.id}>{saving ? "正在验证并连接…" : "保存并连接"}</Button>
					</div>
				</form>
			</div>}
			{configured && <Button size="sm" variant="ghost" onClick={() => void onRefresh()} data-settings-channel-refresh={channel.id}><RefreshCw className="size-3.5" aria-hidden="true" />刷新状态</Button>}
		</div>
	</article>;
}

function ChannelsSection({ cardCls, fetchImpl }: Props) {
	const sectionRef = useRef<HTMLElement>(null);
	useLayoutEffect(() => {
		if (window.location.hash !== "#settings-sec-channels") return;
		sectionRef.current?.scrollIntoView?.({ block: "start" });
		sectionRef.current?.focus({ preventScroll: true });
	}, []);
	const [channels, setChannels] = useState<Channel[]>([]), [error, setError] = useState(false), [refresh, setRefresh] = useState(0);
	// Keep sibling cards mounted while refreshing an authorized channel so their polls can finish.
	const load = async () => {
		try { const result = await apiFetch<ChannelsResponse>("/api/settings/channels", { fetchImpl }); setChannels(Array.isArray(result.channels) ? result.channels : []); setError(false); }
		catch { setError(true); }
	};
	useEffect(() => { void load(); }, [fetchImpl, refresh]);
	return <section ref={sectionRef} tabIndex={-1} id="settings-sec-channels" data-settings-channels-section="" className="scroll-mt-17 space-y-6">
		<header><h2 className="text-meta font-semibold text-ink">消息通道</h2></header>
		{error && <div role="alert" className="flex items-center justify-between gap-3 rounded-lg border border-danger-edge bg-danger-surface px-3.5 py-2.5 text-caption text-danger-ink"><span>暂时无法读取消息通道状态，请稍后重试。</span><Button size="sm" variant="secondary" onClick={() => setRefresh((value) => value + 1)}>重试</Button></div>}
		{!error && channels.map((channel) => <ChannelCard key={channel.id} channel={channel} cardCls={cardCls} fetchImpl={fetchImpl} onRefresh={load} />)}
	</section>;
}

export default ChannelsSection;
