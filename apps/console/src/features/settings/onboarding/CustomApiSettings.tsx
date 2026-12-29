import { redactSecretLike } from "@/data/desktop/secrets.ts";
import { OnboardingModelPicker } from "./OnboardingModelPicker.tsx";
import { Button, Icon } from "@/ui/desktop/primitives.tsx";

import { CUSTOM_API_PRESETS } from "./onboarding-model.ts";
import type { useOnboardingState } from "./use-onboarding-state.ts";
import type { useOnboardingLaunch } from "./use-onboarding-launch.ts";

export function CustomApiSettings({ state, actions }: {
	state: ReturnType<typeof useOnboardingState>;
	actions: ReturnType<typeof useOnboardingLaunch>;
}) {
	const {
		apiPreset, baseUrl, apiKey, apiKeyError, showApiKey, setShowApiKey, testingApi,
		apiTestResult, fetchedApiModels, baseUrlInputId, apiKeyInputId, apiKeyInputRef, urlValidation,
		bridge,
		customModel,
		setCustomModelInputActive,
	} = state;
	const {
		selectApiPreset, handleBaseUrlChange, handleApiKeyChange, savedProvider, savedKeySource, savedApiKeyEnv, customApiRequiresKey,
		handleCustomModelChange, runCustomApiModelFetch, activePresetSpec, activeApiModelOptions,
	} = actions;
	return (
		<div className="ldk-onboard-section" role="tabpanel">
			<div className="ldk-protocol-row" role="group" aria-label="模型接口预设">
				{CUSTOM_API_PRESETS.map((preset) => (
					<button
						key={preset.id}
						type="button"
						className="ldk-preset-btn"
						data-api-preset={preset.id}
						data-selected={apiPreset === preset.id ? "true" : "false"}
						aria-pressed={apiPreset === preset.id}
						onClick={() => selectApiPreset(preset.id)}
					>
						{preset.label}
					</button>
				))}
			</div>

			<div className="ldk-field-stack">
				<label htmlFor={baseUrlInputId} className="ldk-field-label">
					接口地址（Base URL）
				</label>
				<input
					id={baseUrlInputId}
					type="url"
					className="ldk-input"
					data-baseurl-input=""
					value={baseUrl}
					onChange={(e) => handleBaseUrlChange(e.target.value)}
					placeholder={activePresetSpec.baseUrl}
					aria-invalid={!urlValidation.valid || undefined}
				/>
				{!urlValidation.valid ? (
					<p className="ldk-field-err" role="alert">
						{urlValidation.error}
					</p>
				) : (
					<p className="ldk-field-hint">
						支持 OpenAI / Anthropic 兼容中转及国内厂商（DeepSeek、通义千问/百炼、智谱 GLM、Kimi、火山方舟），裸域名将自动探测 /v1。
					</p>
				)}
			</div>

			<div className="ldk-field-stack">
				<label htmlFor={apiKeyInputId} className="ldk-field-label">
					API Key（{customApiRequiresKey ? "必填" : "选填"}，仅保存在本机，仅在验证与对话时直连所选接口）
				</label>
				<div className="ldk-input-row">
					<input
						ref={apiKeyInputRef}
						id={apiKeyInputId}
						type={showApiKey ? "text" : "password"}
						className="ldk-input"
						data-apikey-input=""
						required={customApiRequiresKey}
						autoComplete="off"
						value={apiKey}
						onChange={(e) => handleApiKeyChange(e.target.value)}
						placeholder={
							savedProvider
								? savedKeySource === "env"
									? (savedApiKeyEnv ? `已检测到环境变量 ${savedApiKeyEnv}，留空直接使用` : "已检测到环境变量密钥，留空直接使用")
									: "已保存密钥，留空保持不变"
								: customApiRequiresKey
									? activePresetSpec.apiKeyPlaceholder
									: "无需密钥可留空"
						}
						aria-invalid={apiKeyError ? true : undefined}
					/>
					<Button
						variant="ghost"
						onClick={() => setShowApiKey((v) => !v)}
						ariaLabel={showApiKey ? "隐藏 API Key" : "显示 API Key"}
					>
						{showApiKey ? "隐藏" : "显示"}
					</Button>
					{bridge.verifyConnectivity ? (
						<Button
							variant="secondary"
							disabled={!urlValidation.valid}
							busy={testingApi}
							onClick={() => void runCustomApiModelFetch()}
							data-test-provider-btn=""
						>
							{testingApi ? "检测中…" : "测试并拉取模型"}
						</Button>
					) : null}
				</div>
				{apiKeyError ? (
					<p className="ldk-field-err" role="alert" data-apikey-error="">
						{apiKeyError}
					</p>
				) : null}
				{apiTestResult ? (
					<p
						className={apiTestResult.ok ? "ldk-field-ok" : "ldk-field-err"}
						role={apiTestResult.ok ? "status" : "alert"}
						data-api-test-status={apiTestResult.ok ? "ok" : "error"}
					>
						{apiTestResult.ok ? <Icon name="check" size={14} /> : null}
						{apiTestResult.ok
							? `已连通（${apiTestResult.latencyMs} ms）${fetchedApiModels.length > 0 ? `，获取到 ${fetchedApiModels.length} 个可用模型` : ""}`
							: redactSecretLike(apiTestResult.detail)}
					</p>
				) : null}
			</div>

			<OnboardingModelPicker
				mode="custom_api"
				engineName={activePresetSpec.label}
				catalogKey={baseUrl}
				label="默认模型"
				value={customModel}
				onChange={handleCustomModelChange}
				options={activeApiModelOptions}
				source={fetchedApiModels.length > 0 ? "live" : activePresetSpec.recommendedModels.length > 0 ? "curated" : undefined}
				placeholder={activePresetSpec.modelPlaceholder}
				onCustomModeChange={setCustomModelInputActive}
			/>
		</div>
	);
}
