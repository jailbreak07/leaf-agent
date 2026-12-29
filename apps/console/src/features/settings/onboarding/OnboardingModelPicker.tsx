import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { CliModelOption } from "@/data/desktop/contracts.ts";
import { copyTextWithFallback } from "@/data/desktop/platform-ui.ts";
import { Icon } from "@/ui/desktop/primitives.tsx";

const CUSTOM_SENTINEL = "__leaf_custom_model__";

interface OnboardingModelPickerProps {
	mode: "cli" | "local_model" | "custom_api";
	engineName: string;
	/** Optional key (e.g. custom API baseUrl) whose change resets filter query without collapsing custom input. */
	catalogKey?: string;
	value: string;
	onChange: (nextModel: string) => void;
	options: readonly CliModelOption[];
	defaultModel?: string | null;
	loading?: boolean;
	source?: "live" | "local_config" | "curated";
	authState?: "authenticated" | "unauthenticated" | "unknown" | "unconfirmed";
	note?: string | null;
	slowProbeHint?: string | null;
	timedOut?: boolean;
	diagnosticHints?: readonly string[];
	loginCommand?: string | null;
	onRefresh?: () => void;
	onInAppLogin?: () => void;
	inAppLoginBusy?: boolean;
	actionPanel?: ReactNode;
	placeholder?: string;
	label?: string;
	selectId?: string;
	onCustomModeChange?: (active: boolean) => void;
}

function formatOptionLabel(opt: CliModelOption): string {
	const base = opt.label && opt.label !== opt.id ? `${opt.label} (${opt.id})` : opt.id;
	const tags: string[] = [];
	if (opt.isDefault) tags.push("当前默认");
	if (opt.source === "curated") tags.push("常用预设");
	if (opt.disabledReason) tags.push(`不可用：${opt.disabledReason}`);
	return tags.length > 0 ? `${base} · ${tags.join(" · ")}` : base;
}

export function OnboardingModelPicker({
	mode,
	engineName,
	catalogKey,
	value,
	onChange,
	options,
	defaultModel = null,
	loading = false,
	source,
	authState,
	note = null,
	slowProbeHint = null,
	timedOut = false,
	diagnosticHints,
	loginCommand = null,
	onRefresh,
	onInAppLogin,
	inAppLoginBusy = false,
	actionPanel = null,
	placeholder,
	label,
	selectId: externalSelectId,
	onCustomModeChange,
}: OnboardingModelPickerProps) {
	const generatedId = useId();
	const selectId = externalSelectId ?? `${generatedId}-select`;
	const customInputId = `${generatedId}-custom`;
	const filterInputId = `${generatedId}-filter`;

	const [customMode, setCustomMode] = useState(false);
	const [customModelInteracted, setCustomModelInteracted] = useState(false);
	const [filterQuery, setFilterQuery] = useState("");
	const [copyLoginState, setCopyLoginState] = useState<"idle" | "copied" | "failed">("idle");
	const aliveRef = useRef(true);
	const lastLocalValueRef = useRef<string | null>(null);

	useEffect(() => {
		aliveRef.current = true;
		return () => {
			aliveRef.current = false;
		};
	}, []);

	useEffect(() => {
		setFilterQuery("");
		setCustomMode(false);
		lastLocalValueRef.current = null;
	}, [engineName, mode]);

	useEffect(() => {
		setFilterQuery("");
	}, [catalogKey]);

	useEffect(() => {
		if (mode !== "custom_api" || options.length <= 8) {
			setFilterQuery("");
		}
	}, [mode, options.length]);

	useEffect(() => {
		setCopyLoginState("idle");
	}, [loginCommand]);

	const trimmedValue = value.trim();
	const optionMatchesValue = useMemo(
		() => trimmedValue.length > 0 && options.some((o) => o.id === trimmedValue),
		[options, trimmedValue],
	);

	// Exit customMode only when an external value update selects a known option
	// (never collapse on empty input when entering custom mode or clearing text while typing).
	useEffect(() => {
		if (optionMatchesValue && trimmedValue !== lastLocalValueRef.current?.trim()) {
			setCustomMode(false);
		}
	}, [optionMatchesValue, trimmedValue]);

	const filteredOptions = useMemo(() => {
		if (mode !== "custom_api" || options.length <= 8) return options;
		const q = filterQuery.trim().toLowerCase();
		if (!q) return options;
		return options.filter(
			(o) => o.id.toLowerCase().includes(q) || (o.label ? o.label.toLowerCase().includes(q) : false),
		);
	}, [mode, options, filterQuery]);

	const visibleOptions = useMemo(() => {
		if (!trimmedValue || !optionMatchesValue) return filteredOptions;
		if (filteredOptions.some((o) => o.id === trimmedValue)) return filteredOptions;
		const selectedOpt = options.find((o) => o.id === trimmedValue);
		return selectedOpt ? [selectedOpt, ...filteredOptions] : filteredOptions;
	}, [filteredOptions, optionMatchesValue, options, trimmedValue]);

	const isUsingCustomInput =
		mode !== "local_model" &&
		(customMode || (trimmedValue.length > 0 && !optionMatchesValue));
	useEffect(() => { onCustomModeChange?.(isUsingCustomInput); }, [isUsingCustomInput, onCustomModeChange]);

	const selectValue = isUsingCustomInput
		? CUSTOM_SENTINEL
		: trimmedValue && optionMatchesValue
			? trimmedValue
			: mode === "local_model"
				? (options[0]?.id ?? "")
				: "";

	const autoDefaultLabel =
		mode === "cli"
			? defaultModel
				? `跟随 CLI 默认（${defaultModel}）`
				: `使用 ${engineName} 默认模型（自动）`
			: "使用接口默认模型（留空）";

	const handleSelectChange = (next: string) => {
		if (next === CUSTOM_SENTINEL) {
			setCustomMode(true);
			setCustomModelInteracted(true);
			onCustomModeChange?.(true);
			if (optionMatchesValue) {
				lastLocalValueRef.current = "";
				onChange("");
			}
			return;
		}
		setCustomMode(false);
		setCustomModelInteracted(false);
		onCustomModeChange?.(false);
		lastLocalValueRef.current = next;
		onChange(next);
	};

	const copyLoginCommand = async () => {
		if (!loginCommand) return;
		const ok = await copyTextWithFallback(loginCommand);
		if (!aliveRef.current) return;
		setCopyLoginState(ok ? "copied" : "failed");
		if (ok) {
			setTimeout(() => {
				if (aliveRef.current) setCopyLoginState((prev) => (prev === "copied" ? "idle" : prev));
			}, 1800);
		}
	};

	const isAuthProbing = mode === "cli" && loading && (authState === "unauthenticated" || authState === "unconfirmed");
	const hasProbeDiagnostic = mode === "cli" && !loading && Boolean(timedOut || diagnosticHints?.length);
	const showLoginHelp = mode === "cli" && !hasProbeDiagnostic && !loading && (authState === "unauthenticated" || authState === "unconfirmed");

	const sourceBadgeText =
		loading
			? "正在获取模型列表…"
			: showLoginHelp
				? authState === "unconfirmed" ? "登录态待确认" : "需先完成登录"
				: source === "live"
					? `实时列表 · ${options.length} 个模型`
					: source === "local_config" && defaultModel
						? `本机配置 · ${defaultModel}`
						: source === "curated" && options.length > 0
							? "常用预设"
							: null;

	return (
		<div className="ldk-model-picker" data-model-picker={mode}>
			{isAuthProbing ? (
				<>
					<div className="ldk-model-auth-hint" role="status" data-cli-auth-probing="">
						<span>正在确认 {engineName} 登录态与可用模型…</span>
					</div>
					{slowProbeHint ? (
						<p className="ldk-model-phase-hint" role="status" data-cli-probe-phase-hint="">
							{slowProbeHint}
						</p>
					) : null}
					{actionPanel}
				</>
			) : showLoginHelp ? (
				<>
					<div className="ldk-model-auth-hint" role="status" data-cli-login-hint="">
						<span>
							{authState === "unconfirmed" ? (
								<>暂未确认 {engineName} 登录态。已登录可重新检测，未登录可运行 <code>{loginCommand}</code>。</>
							) : loginCommand ? (
								<>
									尚未登录 {engineName}，请{onInAppLogin ? "点击「一键登录」或" : ""}在终端运行 <code>{loginCommand}</code> 后重新检测。
								</>
							) : (
								<>尚未登录 {engineName}，请完成登录后点击重新检测。</>
							)}
						</span>
						<div className="ldk-model-auth-actions">
							{onInAppLogin ? (
								<button
									type="button"
									className="ldk-btn ldk-btn-sm"
									data-cli-login-btn=""
									disabled={inAppLoginBusy || loading}
									onClick={onInAppLogin}
								>
									{inAppLoginBusy ? "登录中…" : "一键登录"}
								</button>
							) : null}
							{loginCommand ? (
								<button
									type="button"
									className="ldk-link-btn"
									data-copy-login-cmd=""
									data-copy-state={copyLoginState}
									onClick={() => void copyLoginCommand()}
								>
									{copyLoginState === "copied"
										? "已复制"
										: copyLoginState === "failed"
											? "复制失败，请手动复制"
											: "复制命令"}
								</button>
							) : null}
							{onRefresh ? (
								<button
									type="button"
									className="ldk-link-btn"
									data-model-refresh=""
									disabled={loading}
									onClick={onRefresh}
								>
									{loading ? "检测中…" : "重新检测"}
								</button>
							) : null}
						</div>
					</div>
					{actionPanel}
				</>
			) : (
				<>
					<div className="ldk-model-picker-head">
						<label htmlFor={selectId} className="ldk-model-picker-label">
							{label ?? "模型"}
						</label>
						{sourceBadgeText ? (
							<span className="ldk-model-picker-source" data-model-source={loading ? "loading" : (source ?? "none")}>
								{sourceBadgeText}
							</span>
						) : null}
					</div>

					{mode === "custom_api" && options.length > 8 ? (
						<input
							id={filterInputId}
							type="search"
							className="ldk-input ldk-input-compact"
							data-model-filter-input=""
							value={filterQuery}
							onChange={(e) => setFilterQuery(e.target.value)}
							placeholder={`筛选 ${options.length} 个可用模型…`}
							aria-label="筛选可用模型"
						/>
					) : null}

					<div className="ldk-model-picker-row">
						<select
							id={selectId}
							className="ldk-select"
							data-model-select={mode}
							value={selectValue}
							onChange={(e) => handleSelectChange(e.target.value)}
							aria-label={label ?? `${engineName} 模型选择`}
						>
							{mode !== "local_model" ? <option value="" className="bg-sheet text-ink">{autoDefaultLabel}</option> : null}
							{visibleOptions.map((opt) => (
								<option key={opt.id} value={opt.id} disabled={Boolean(opt.disabledReason)} className="bg-sheet text-ink">
									{formatOptionLabel(opt)}
								</option>
							))}
							{mode !== "local_model" ? <option value={CUSTOM_SENTINEL} className="bg-sheet text-ink">输入自定义模型名…</option> : null}
						</select>

						{onRefresh ? (
							<button
								type="button"
								className="ldk-icon-btn"
								data-model-refresh=""
								disabled={loading}
								onClick={onRefresh}
								aria-label={`刷新 ${engineName} 模型列表`}
								title="刷新实时模型列表"
							>
								<Icon name="refresh" size={14} className={loading ? "ldk-spin" : undefined} />
							</button>
						) : null}
					</div>

					{isUsingCustomInput ? (
						<div className="ldk-model-custom-row">
							<input
								id={customInputId}
								type="text"
								className="ldk-input ldk-input-compact"
								data-local-model-input={mode === "cli" ? "" : undefined}
								data-model-input={mode === "custom_api" ? "" : undefined}
								value={value}
								onChange={(e) => {
									const next = e.target.value;
									setCustomMode(true);
									setCustomModelInteracted(true);
									onCustomModeChange?.(true);
									lastLocalValueRef.current = next;
									onChange(next);
								}}
								placeholder={placeholder ?? "输入模型名（例如 sonnet / gpt-6.2-sol）"}
								aria-label={mode === "custom_api" ? "自定义默认模型名" : "自定义模型名"}
							/>
							<button
								type="button"
								className="ldk-link-btn"
								onClick={() => {
									setCustomMode(false);
									setCustomModelInteracted(false);
									onCustomModeChange?.(false);
									lastLocalValueRef.current = "";
									onChange("");
								}}
							>
								恢复默认
							</button>
						</div>
					) : null}
					{mode === "custom_api" && customModelInteracted && !value.trim() ? <p role="status" data-custom-model-hint="" className="ldk-field-hint">请输入要调用的模型名称</p> : null}

					{loading && slowProbeHint ? (
						<p className="ldk-model-phase-hint" role="status" data-cli-probe-phase-hint="">
							{slowProbeHint}
						</p>
					) : null}

					{!loading && (timedOut || (diagnosticHints && diagnosticHints.length > 0)) ? (
						<div
							className="ldk-model-diagnostic-box"
							role="status"
							data-cli-probe-diagnostics=""
							data-cli-probe-timed-out={timedOut ? "true" : "false"}
						>
							{note ? <p className="ldk-model-diagnostic-lead">{note}</p> : null}
							{diagnosticHints && diagnosticHints.length > 0 ? (
								<ul className="ldk-model-diagnostic-list">
									{diagnosticHints.map((hint, idx) => (
										<li key={idx}>{hint}</li>
									))}
								</ul>
							) : null}
							<div className="ldk-model-auth-actions">
								{onRefresh ? (
									<button
										type="button"
										className="ldk-btn ldk-btn-sm"
										data-cli-diagnostic-retry=""
										disabled={loading}
										onClick={onRefresh}
									>
										重新检测
									</button>
								) : null}
								{onInAppLogin ? (
									<button
										type="button"
										className="ldk-link-btn"
										data-cli-login-btn=""
										disabled={inAppLoginBusy || loading}
										onClick={onInAppLogin}
									>
										{inAppLoginBusy ? "登录中…" : "应用内登录"}
									</button>
								) : null}
							</div>
						</div>
					) : note ? (
						<p className="ldk-model-note" role="status">
							{note}
						</p>
					) : null}
					{actionPanel}
				</>
			)}
		</div>
	);
}
