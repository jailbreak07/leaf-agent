import "@/styles/components.css";
import { Badge, Button, Icon, Notice, StatusDot } from "@/ui/desktop/primitives.tsx";
import { useMinuteNow } from "@/ui/view-memory.ts";
import {
	MAC_CLI,
	NODE_CONNECT_COMMAND,
	MIN_LAN_PASSPHRASE_LENGTH,
	COPY_FAILED_NOTICE,
	type NodePairingSectionProps,
	formatNodeVersionLabel,
	describeNodeVersionMismatch,
	formatCountdown,
	formatHeartbeat,
	formatChildDisconnectReason,
} from "./node-pairing-model.ts";
import { useNodePairing } from "./use-node-pairing.ts";

const nodeLabels = new Map([
	["darwin", "macOS"], ["win32", "Windows"], ["linux", "Linux"],
	["coding_cli", "编程工具"], ["fs", "文件同步"], ["bwrap", "沙箱隔离"], ["worktree", "独立工作树"],
]);
const nodeLabel = (key: string) => nodeLabels.get(key) ?? key;
const cleanExecutionStatus = (status: string) => status.replace(/\bbwrap\b/gi, "沙箱隔离").replace(/\bworktree\b/gi, "独立工作树");
const cleanVisibleVersion = (label: string | null) => {
	if (!label) return null;
	const withoutSha = label.replace(/\s*\([0-9a-f]{12}\)/gi, "").trim();
	return /^[0-9a-f]{12}$/i.test(withoutSha) ? "版本未知" : withoutSha;
};

export function NodePairingSection(props: NodePairingSectionProps) {
	const pairing = useNodePairing(props);
	const now = useMinuteNow();
	if (!pairing) return null;
	const {
		headingId, listId, labelInputId, lanPassphraseId, joinHeadingId, joinUrlId, joinCodeId, joinLabelId,
		nodes, network, remoteNode, hostBuild, loading, loadError, lanPassphrase, setLanPassphrase, lanSaving,
		lanError, clientOs, deviceLabel, setDeviceLabel, minting, pairResult, pairError, confirmAction,
		setConfirmAction, revokingId, removingId, setSelectedIp, copyFeedback, setCopyFeedback, joinUrl,
		setJoinUrl, joinCode, setJoinCode, joinLabel, setJoinLabel, joining, joinError, setJoinError,
		confirmLeave, setConfirmLeave, leaving, repairFormOpen, setRepairFormOpen, pollWarning, refreshNodes,
		remainingMs, pairExpired, pairRedeemed, targetPlatform, setTargetPlatform, isPublic, isDesktop, restartTarget, isLoopback, canJoinHostAsNode,
		persistedLanEnabled, hasPersistedPassphrase, pendingLanDisable, handleEnableLan, handleDisableLan,
		handleMintPairCode, handleRevoke, handleRemove, handleLeaveHost, handleJoinHost, handleCopy,
		copyButtonState, copyButtonLabel, addresses, lanIp, targetUrl, expectedLanUrl, pairCommand,
		effectiveChildConn, showJoinForm, bridge, timeZone, hostAppVersionProp, hostBuildCommitProp, embedded,
	} = pairing;
	const commandKind = pairCommand ? "command" : "cli";
	const confirmingLeave = bridge.leaveHostAsNode && remoteNode && confirmLeave?.nodeId === remoteNode.nodeId && confirmLeave.pairedAt === remoteNode.pairedAt;
	const credentialRevoked = effectiveChildConn?.state === "disconnected" && effectiveChildConn.reason?.toLowerCase().includes("credential_revoked");
	const childNoticeTone = effectiveChildConn
		? effectiveChildConn.state === "connected"
			? "ok"
			: effectiveChildConn.state === "reconnecting"
				? "warn"
				: effectiveChildConn.state === "disconnected"
					? "danger"
					: "neutral"
		: isDesktop
			? "neutral"
			: "warn";
	const childNoticeTitle = effectiveChildConn ? (
		<span className="ldk-node-title-row">
			<StatusDot
				tone={
					effectiveChildConn.state === "connected"
						? "ok"
						: effectiveChildConn.state === "disconnected"
							? "red"
							: "amber"
				}
				pulse={effectiveChildConn.state === "connecting" || effectiveChildConn.state === "reconnecting"}
			/>
			<span>
				{effectiveChildConn.state === "connected"
					? effectiveChildConn.owner === "cli"
						? "已连接至主机（由本机 CLI 节点接管在线）"
						: "已连接至主机"
					: effectiveChildConn.state === "connecting"
						? effectiveChildConn.owner === "cli"
							? "正在连接主机…（本机 CLI 节点连接中）"
							: "正在连接主机…"
						: effectiveChildConn.state === "reconnecting"
							? "正在重连主机…"
							: "与主机连接已断开"}
			</span>
		</span>
	) : isDesktop ? (
		"本机已保存主机配置"
	) : (
		"本机已保存主机配置（需在终端运行 leaf node connect 上线）"
	);

	return (
		<section className="ldk-node-pairing" data-node-pairing-section="" data-embedded={embedded ? "true" : undefined} aria-label={embedded ? "多机节点配对" : undefined} aria-labelledby={embedded ? undefined : headingId}>
			<div className="ldk-node-pairing-head">
				{!embedded ? (
					<h3 id={headingId} className="ldk-category-title">
						<Icon name="monitor" />
						多机节点配对
					</h3>
				) : null}
				<div className="ldk-node-pairing-actions">
					{network && !pendingLanDisable ? (
						<Badge tone={isLoopback ? "warn" : "ok"} data-node-network-mode={isPublic ? "public" : isLoopback ? "loopback" : "lan"}>
							{isPublic ? "公网接入已就绪" : isLoopback ? "仅本机监听" : "局域网接入已开启"}
						</Badge>
					) : null}
					<Button variant="ghost" onClick={() => void refreshNodes()} busy={loading} ariaLabel="刷新已配对设备列表">
						<Icon name="refresh" />
						刷新
					</Button>
				</div>
			</div>

			{!isPublic && addresses.length > 1 ? (
				<label className="ldk-node-pair-caption">
					局域网地址
					<select
						className="ldk-select"
						value={lanIp}
						onChange={(event) => {
							setSelectedIp(event.target.value);
							setCopyFeedback(null);
						}}
					>
						{addresses.map((ip, index) => (
							<option key={ip} value={ip} className="bg-sheet text-ink">{ip}{index === 0 ? "（推荐）" : ""}</option>
						))}
					</select>
				</label>
			) : null}

			{isLoopback ? (
				<Notice tone={persistedLanEnabled ? "info" : "warn"} title={persistedLanEnabled ? "已保存，重启应用后生效" : "当前仅允许本机访问（127.0.0.1）"}>
					{persistedLanEnabled ? (
						<>
							<p>
								局域网配对配置已保存。请重启 Leaf Agent {restartTarget}后，再在本页生成跨机配对码。
							</p>
							{expectedLanUrl ? (
								<p>
									重启后，另一台电脑可通过主机地址 <code>{expectedLanUrl}</code> 接入本机。
								</p>
							) : null}
						</>
					) : (
						<>
							<p>
								当前仅监听本机回环地址，另一台电脑无法直接连入。请在下方设置至少 {MIN_LAN_PASSPHRASE_LENGTH} 位访问口令并开启局域网配对，保存后重启 Leaf Agent {restartTarget}。
							</p>
							{expectedLanUrl ? (
								<p>
									开启并重启后，局域网设备可通过 <code>{expectedLanUrl}</code> 接入本机。
								</p>
							) : null}
						</>
					)}
				</Notice>
			) : network && !isPublic ? (
				<Notice tone={pendingLanDisable ? "warn" : "ok"} title={pendingLanDisable ? "已保存，重启应用后生效" : "已开启局域网接入"}>
					{pendingLanDisable ? (
						<span>已保存关闭配置，重启 Leaf Agent {restartTarget}后将恢复仅本机监听（127.0.0.1）。</span>
					) : targetUrl ? (
						<span>
							本机局域网主机地址：<code>{targetUrl}</code>（需通过一次性配对码或口令验证接入）
						</span>
					) : (
						<span>
							当前监听 {network.bindHost}
							{network.port ? `:${network.port}` : ""}，已开启鉴权保护。
						</span>
					)}
				</Notice>
			) : null}

			{network && !isPublic && typeof bridge.updateNodeLanConfig === "function" ? (
				<div className="ldk-node-lan-box" data-lan-config-section="">
					<div className="ldk-node-lan-head">
						<div>
							<h4 className="ldk-node-sub-title">主机局域网配对开关（本机作为主机）</h4>
							<p className="ldk-node-pair-subhint">
								开启后会将访问口令安全保存在本机私密文件（仅当前用户可读）；关闭后将保存关闭状态并恢复仅本机访问。
							</p>
						</div>
					</div>
					{lanError ? (
						<Notice tone="danger" role="alert">
							{lanError}
						</Notice>
					) : null}
					{isLoopback && !persistedLanEnabled ? (
						<div className="ldk-node-lan-controls" data-lan-enable-form="">
							<label htmlFor={lanPassphraseId} className="ldk-sr-only">
								局域网访问口令（至少 16 位）
							</label>
							<input
								id={lanPassphraseId}
								type="password"
								className="ldk-input ldk-node-label-input"
								value={lanPassphrase}
								onChange={(e) => setLanPassphrase(e.target.value)}
								placeholder={
									hasPersistedPassphrase
										? `已配置访问口令，留空沿用或输入新口令（至少 ${MIN_LAN_PASSPHRASE_LENGTH} 位）`
										: `设置局域网访问口令（至少 ${MIN_LAN_PASSPHRASE_LENGTH} 位）`
								}
								autoComplete="new-password"
								data-lan-passphrase-input=""
							/>
							<Button
								variant="primary"
								onClick={() => void handleEnableLan()}
								busy={lanSaving}
								data-lan-enable-btn=""
							>
								开启局域网配对
							</Button>
						</div>
					) : (
						<div className="ldk-node-lan-controls">
							{isLoopback && persistedLanEnabled ? (
								<Button variant="secondary" onClick={() => void handleDisableLan()} busy={lanSaving} data-lan-disable-btn="">
									取消并关闭局域网配对
								</Button>
							) : pendingLanDisable ? (
								<Button variant="primary" onClick={() => void handleEnableLan()} busy={lanSaving} data-lan-enable-btn="">
									重新开启局域网配对
								</Button>
							) : (
								<Button variant="secondary" onClick={() => void handleDisableLan()} busy={lanSaving} data-lan-disable-btn="">
									关闭局域网配对
								</Button>
							)}
						</div>
					)}
				</div>
			) : null}

			{loadError ? (
				<Notice tone="danger" role="alert" title="无法读取设备列表">
					{loadError}
				</Notice>
			) : pollWarning ? (
				<Notice tone="warn" role="status" data-node-poll-warning="">
					{pollWarning}
				</Notice>
			) : null}
			{pairError ? (
				<Notice tone="danger" role="alert">
					{pairError}
				</Notice>
			) : null}

			<div className="ldk-node-pair-box" data-node-pair-box="">
				<h4 className="ldk-node-sub-title">生成一次性配对码（让另一台电脑连入此主机）</h4>
				<div className="ldk-node-pair-controls">
					<label htmlFor={labelInputId} className="ldk-sr-only">
						新设备备注名称
					</label>
					<input
						id={labelInputId}
						type="text"
						className="ldk-input ldk-node-label-input"
						value={deviceLabel}
						onChange={(e) => setDeviceLabel(e.target.value)}
						placeholder="备注（选填），例如办公室电脑"
						maxLength={64}
						disabled={!network || isLoopback || lanSaving}
					/>
					<Button
						variant="primary"
						onClick={() => void handleMintPairCode()}
						busy={minting}
						disabled={!network || isLoopback || lanSaving}
						data-mint-pair-code=""
					>
						<Icon name="plug" />
						配对新设备（生成配对码）
					</Button>
				</div>

				{isLoopback && !persistedLanEnabled ? (
					<p className="ldk-node-pair-subhint" data-loopback-pair-blocked="">
						当前未开启局域网配对，暂不能生成跨机配对码。请先在上方开启局域网配对并重启{restartTarget}。
					</p>
				) : null}

				{pairResult && !isLoopback ? (
					<div className="ldk-node-pair-result" data-node-pair-result="" data-expired={pairExpired ? "true" : undefined} data-redeemed={pairRedeemed ? "true" : undefined}>
						{pairRedeemed ? (
							<Notice
								tone="ok"
								role="status"
								title="该配对码已完成配对"
								data-node-pair-redeemed-notice=""
								action={
									<Button
										variant="primary"
										onClick={() => void handleMintPairCode()}
										busy={minting}
										disabled={isLoopback}
										data-regenerate-pair-code=""
									>
										生成新配对码
									</Button>
								}
							>
								该配对码已完成配对
							</Notice>
						) : null}
						{pairExpired && !pairRedeemed ? (
							<Notice
								tone="warn"
								role="status"
								title="配对码已过期"
								data-node-pair-expired-notice=""
								action={
									<Button
										variant="primary"
										onClick={() => void handleMintPairCode()}
										busy={minting}
										disabled={isLoopback}
										data-regenerate-pair-code=""
									>
										重新生成配对码
									</Button>
								}
							>
								该配对码已失效，请重新生成后再复制给另一台电脑。
							</Notice>
						) : null}
						<p className="ldk-node-pair-subhint">
							在另一台 Mac、Windows 或 Linux 电脑上打开 Leaf Agent 桌面端，进入「设置 → 节点与工具 → 多机节点 → 管理 → 作为子节点加入另一台电脑」，分别粘贴主机地址和配对码，点击「配对并保存节点配置」。无需打开终端。
						</p>
						{targetUrl ? (
							<div className="ldk-node-pair-code-row">
								<div>
									<span className="ldk-node-pair-caption">主机地址（复制给另一台电脑）</span>
									<code className="ldk-node-pair-cmd" data-node-pair-url="">
										{targetUrl}
									</code>
								</div>
								<Button
									variant="secondary"
									data-copy-state={copyButtonState("url")}
									onClick={() => void handleCopy("url", targetUrl)}
								>
									{copyButtonLabel("url", "复制主机地址", "已复制主机地址")}
								</Button>
							</div>
						) : null}

						<div className="ldk-node-pair-code-row">
							<div>
								<span className="ldk-node-pair-caption">一次性配对码</span>
								<code className="ldk-node-pair-code" data-node-pair-code="">
									{pairResult.code}
								</code>
							</div>
							<div className="ldk-node-pair-meta">
								<Badge tone={pairRedeemed ? "ok" : pairExpired ? "danger" : "info"} data-node-pair-countdown="">
									{pairRedeemed ? "该配对码已完成配对" : formatCountdown(remainingMs)}
								</Badge>
								<Button
									variant="secondary"
									disabled={pairExpired || pairRedeemed}
									data-copy-state={copyButtonState("code")}
									onClick={() => void handleCopy("code", pairResult.code)}
								>
									{copyButtonLabel("code", "仅复制配对码", "已复制配对码")}
								</Button>
							</div>
						</div>

						{copyFeedback?.status === "failed" &&
							(copyFeedback.kind === "url" || (!pairExpired && !pairRedeemed && copyFeedback.kind === "code")) ? (
							<Notice tone="danger" role="alert" data-copy-error="">
								{COPY_FAILED_NOTICE}
							</Notice>
						) : null}
					</div>
				) : null}
			</div>

			<details className="ldk-node-pair-cmd-row space-y-2" data-node-cli-platform={clientOs}>
				<summary>如何在另一台电脑上通过命令行接入？</summary>
				{pairCommand && (
					<label className="ldk-node-pair-caption">
						目标机器系统
						<select
							className="ldk-select"
							value={targetPlatform}
							onChange={(event) => {
								setTargetPlatform(event.target.value === "windows" ? "windows" : "unix");
								setCopyFeedback(null);
							}}
						>
							<option value="unix" className="bg-sheet text-ink">macOS / Linux</option>
							<option value="windows" className="bg-sheet text-ink">Windows</option>
						</select>
					</label>
				)}
				{clientOs === "macos" && targetPlatform === "unix" && <>
					<p className="ldk-node-pair-subhint">把 Leaf Agent 拖到「应用程序」，下面的命令优先使用应用内置的 Node，旧版应用需在终端安装 Node 24+。在 zsh 中运行下面这行即可在当前终端使用 leaf。要长期使用，可将这一行加入 ~/.zshrc。</p>
					<div className="ldk-node-pair-cmd-box">
						<code className="ldk-node-pair-cmd">{MAC_CLI}</code>
						<Button variant="secondary" data-copy-state={copyButtonState("setup")} onClick={() => void handleCopy("setup", MAC_CLI)}>
							{copyButtonLabel("setup", "复制", "已复制")}
						</Button>
					</div>
				</>}
				<p className="ldk-node-pair-subhint">在待接入的电脑上运行以下命令完成配对：</p>
				{!pairCommand && <code className="ldk-node-pair-cmd">{'leaf node pair --url "<主机地址>" --code "<一次性配对码>"'}</code>}
				<div className="ldk-node-pair-cmd-box">
					<code className="ldk-node-pair-cmd" data-node-pair-command={pairCommand ? "" : undefined}>{pairCommand || NODE_CONNECT_COMMAND}</code>
					<Button
						variant="secondary"
						disabled={pairExpired || pairRedeemed}
						data-copy-state={copyButtonState(commandKind)}
						onClick={() => void handleCopy(commandKind, pairCommand || NODE_CONNECT_COMMAND)}
					>
						{copyButtonLabel(commandKind, "复制连接命令", "已复制连接命令")}
					</Button>
				</div>
				{copyFeedback?.status === "failed" && (copyFeedback.kind === "setup" || copyFeedback.kind === commandKind) ? (
					<Notice tone="danger" role="alert" data-copy-error="">
						{COPY_FAILED_NOTICE}
					</Notice>
				) : null}
			</details>

			{canJoinHostAsNode ? (
				<div
					className="ldk-node-join-box"
					data-node-join-section=""
					data-node-join-mode={isDesktop ? "desktop" : "browser"}
					aria-labelledby={joinHeadingId}
				>
					<h4 id={joinHeadingId} className="ldk-node-sub-title">
						作为子节点加入另一台电脑
					</h4>

					{remoteNode ? (
						<Notice
							tone={childNoticeTone}
							title={childNoticeTitle}
							role="status"
						>
							{effectiveChildConn ? (
								<>
									<p>
										主机：<code>{remoteNode.baseUrl}</code> · 节点 ID：<code>{remoteNode.nodeId}</code>
										{remoteNode.deviceLabel ? <> · 备注：{remoteNode.deviceLabel}</> : null}
									</p>
									{effectiveChildConn.state === "reconnecting" ? (
										<p>{formatChildDisconnectReason(effectiveChildConn.reason)} 后台正在自动重试。</p>
									) : effectiveChildConn.state === "disconnected" ? (
										<p>{formatChildDisconnectReason(effectiveChildConn.reason)}</p>
									) : null}
								</>
							) : isDesktop ? (
								<p>
									主机：<code>{remoteNode.baseUrl}</code> · 节点 ID：<code>{remoteNode.nodeId}</code>
									{remoteNode.deviceLabel ? <> · 备注：{remoteNode.deviceLabel}</> : null}（暂未获取后台节点实时连接状态）。
								</p>
							) : (
								<>
									<p>
										主机：<code>{remoteNode.baseUrl}</code> · 节点 ID：<code>{remoteNode.nodeId}</code>。当前为浏览器 / <code>leaf up</code> 模式，不会自动维持子节点长连；请在终端运行以下命令并保持运行，主机设备列表才会显示在线（如使用了自定义 <code>--data-dir</code>，请附加相同参数）：
									</p>
									<div className="ldk-node-pair-cmd-box">
										<code className="ldk-node-pair-cmd" data-node-connect-command="">
											{NODE_CONNECT_COMMAND}
										</code>
										<Button
											variant="secondary"
											data-copy-state={copyButtonState("connect")}
											onClick={() => void handleCopy("connect", NODE_CONNECT_COMMAND)}
										>
											{copyButtonLabel("connect", "复制连接命令", "已复制连接命令")}
										</Button>
									</div>
									{copyFeedback?.status === "failed" && copyFeedback.kind === "connect" ? (
										<p className="ldk-node-pair-copy-error" role="alert" data-copy-error="">
											{COPY_FAILED_NOTICE}
										</p>
									) : null}
								</>
							)}
							{confirmingLeave && (
								<p>
									{credentialRevoked
										? "将清除本机保存的旧配对凭据；如需重新接入，请在主机端生成新配对码。"
										: isDesktop
											? "退出将断开连接并删除本机配对凭据。再次加入需要新的配对码。主机上的授权需在主机端吊销。"
											: "退出将删除本机配对凭据；如果终端中仍在运行 leaf node connect，请同时手动停止该进程。再次加入需要新的配对码，主机上的授权需在主机端吊销。"}
								</p>
							)}
							<div className="ldk-node-confirm">
								<Button
									variant="secondary"
									disabled={joining || leaving}
									data-toggle-repair-form=""
									onClick={() => {
										setConfirmLeave(null);
										setJoinError(null);
										if (!repairFormOpen) {
											setJoinUrl(cur => cur || remoteNode.baseUrl);
											setJoinLabel(cur => cur || (remoteNode.deviceLabel ?? ""));
										}
										setRepairFormOpen(!repairFormOpen);
									}}
								>
									{repairFormOpen ? "收起配对表单" : "重新配对"}
								</Button>
								{confirmingLeave ? (
									<>
										<Button variant="danger" busy={leaving} onClick={() => void handleLeaveHost()}>确认退出主机</Button>
										<Button variant="secondary" disabled={leaving} onClick={() => setConfirmLeave(null)}>取消</Button>
									</>
								) : bridge.leaveHostAsNode ? (
									<Button variant="danger" disabled={joining || leaving} onClick={() => setConfirmLeave(remoteNode)}>
										退出主机
									</Button>
								) : null}
							</div>
						</Notice>
					) : null}

					{joinError ? (
						<Notice tone="danger" role="alert">
							{joinError}
						</Notice>
					) : null}

					{showJoinForm ? (
						<>
							<p className="ldk-node-pair-subhint" data-node-join-hint="">
								{isDesktop ? (
									<>
										无需安装全局 <code>leaf</code> 命令行工具。粘贴主机电脑的地址与一次性配对码，点击「配对并保存节点配置」即可完成配对并落盘节点身份，由桌面端在后台维持节点连接。
									</>
								) : (
									<>
										当前为浏览器 / <code>leaf up</code> 模式，不含桌面端后台子节点长连服务。点击「配对并保存节点配置」仅完成换码并落盘本机节点身份；保存后需在终端运行 <code>{NODE_CONNECT_COMMAND}</code> 启动节点长连，主机侧才会显示在线。
									</>
								)}
							</p>
							<div className="ldk-node-join-grid">
								<div className="ldk-node-join-field">
									<label htmlFor={joinUrlId} className="ldk-node-pair-caption">
										主机地址
									</label>
									<input
										id={joinUrlId}
										type="text"
										className="ldk-input"
										value={joinUrl}
										onChange={(e) => setJoinUrl(e.target.value)}
										onBlur={(e) => setJoinUrl(e.currentTarget.value.trim())}
										placeholder="例如：http://192.168.1.88:17820"
										data-join-url-input=""
									/>
								</div>
								<div className="ldk-node-join-field">
									<label htmlFor={joinCodeId} className="ldk-node-pair-caption">
										一次性配对码
									</label>
									<input
										id={joinCodeId}
										type="text"
										className="ldk-input"
										value={joinCode}
										onChange={(e) => setJoinCode(e.target.value)}
										onBlur={(e) => setJoinCode(e.currentTarget.value.trim())}
										placeholder="粘贴主机生成的配对码"
										data-join-code-input=""
									/>
								</div>
								<div className="ldk-node-join-field">
									<label htmlFor={joinLabelId} className="ldk-node-pair-caption">
										本机备注名称（可选）
									</label>
									<input
										id={joinLabelId}
										type="text"
										className="ldk-input"
										value={joinLabel}
										onChange={(e) => setJoinLabel(e.target.value)}
										placeholder="例如：办公室 MacBook / 客厅 Windows"
										maxLength={64}
										data-join-label-input=""
									/>
								</div>
							</div>
							<div className="ldk-node-pair-controls">
								<Button variant="primary" onClick={() => void handleJoinHost()} busy={joining} disabled={leaving} data-join-submit-btn="">
									<Icon name="plug" />
									配对并保存节点配置
								</Button>
							</div>
						</>
					) : null}
				</div>
			) : null}

			{loading && !nodes && <p className="ldk-empty" role="status">正在读取设备列表…</p>}
			{nodes && <div className="ldk-node-list-wrap" aria-labelledby={listId}>
				<h4 id={listId} className="ldk-node-list-title">
					已配对设备 <span className="ldk-count">({nodes.length})</span>
				</h4>
				{nodes.length === 0 ? (
					<p className="ldk-empty">还没有配对其他设备。</p>
				) : (
					<ul className="ldk-node-list" aria-label="已配对设备">
						{nodes.map((node) => {
							const isRevoked = node.credentialStatus === "revoked" || Boolean(node.revokedAt);
							const hasActiveCredential = !isRevoked && node.credentialStatus === "active";
							const isOnline = !isRevoked && !loadError && node.connected && node.status === "online";
							const isDraining = !isRevoked && !loadError && node.connected && node.status === "draining";
							const isOffline = !isOnline && !isDraining;
							const canRevoke = hasActiveCredential && typeof bridge.revokePairedNode === "function";
							const canRemove = (isRevoked || (!hasActiveCredential && isOffline)) && typeof bridge.removePairedNode === "function";
							const statusTone = isRevoked ? "danger" : isOnline ? "ok" : "neutral";
							const statusLabel = isRevoked ? "已吊销" : loadError ? "状态未知" : isOnline ? "在线" : isDraining ? "暂停接单" : "离线";
							const effectiveHostVer = hostAppVersionProp ?? hostBuild.appVersion;
							const effectiveHostSha = hostBuildCommitProp ?? hostBuild.buildCommit;
							const versionLabel = formatNodeVersionLabel(node.appVersion, node.nodeSha);
							const versionWarning = describeNodeVersionMismatch(
								node,
								effectiveHostVer,
								effectiveHostSha,
								isOnline || isDraining,
								isRevoked,
							);
							const visibleVersionLabel = cleanVisibleVersion(versionLabel);
							const visibleVersionWarning = versionWarning?.replace(/\s*\([0-9a-f]{12}\)/gi, "").trim();
							const dotTone = isRevoked ? "red" : versionWarning ? "amber" : isOnline ? "ok" : "muted";
							const platformText = [node.os && nodeLabel(node.os), node.arch].filter(Boolean).join(" / ") || "未知平台";
							const tags = [...new Set([...node.capabilities, ...node.runtimes].map(nodeLabel))].slice(0, 6);
							return (
								<li key={node.nodeId} className="ldk-node-row" data-paired-node={node.nodeId} data-status={statusLabel}>
									<StatusDot tone={dotTone} label={`${node.deviceLabel ?? node.nodeId}：${visibleVersionWarning ? `${statusLabel}（${visibleVersionWarning}）` : statusLabel}`} />
									<div className="ldk-node-info">
										<div className="ldk-node-title-row">
											<strong className="ldk-node-name">{node.deviceLabel ?? node.nodeId}</strong>
											{node.deviceLabel && node.deviceLabel !== node.nodeId ? (
												<span className="ldk-node-id">{node.nodeId}</span>
											) : null}
											<Badge tone={statusTone}>{statusLabel}</Badge>
											{versionWarning ? (
												<Badge tone="warn" data-node-version-warning="">
													<span title={versionWarning}>{visibleVersionWarning}</span>
												</Badge>
											) : null}
										</div>
										<p className="ldk-node-meta">
											<span>平台：{platformText}</span>
											{versionLabel ? (
												<span data-node-version="" title={versionLabel ?? undefined}> · 版本：{visibleVersionLabel}</span>
											) : versionWarning ? (
												<span data-node-version=""> · 版本：未上报</span>
											) : null}
											<span> · 最后心跳：{formatHeartbeat(node.lastHeartbeatAt, timeZone, now)}</span>
										</p>
										{isOnline && node.desktopBuildStatus ? <p className="ldk-node-meta">{cleanExecutionStatus(node.desktopBuildStatus)}</p> : null}
										{tags.length > 0 ? (
											<div className="ldk-chip-list">
												{tags.map((tag) => (
													<span key={tag} className="ldk-chip">
														{tag}
													</span>
												))}
											</div>
										) : null}
									</div>
									{canRevoke ? confirmAction?.nodeId === node.nodeId && confirmAction.action === "revoke" ? (
										<div className="ldk-node-confirm">
											<Button variant="danger" onClick={() => { setConfirmAction(null); void handleRevoke(node.nodeId); }}>确认吊销</Button>
											<Button variant="secondary" onClick={() => setConfirmAction(null)}>取消</Button>
										</div>
									) : (
										<Button
											variant="danger"
											onClick={() => setConfirmAction({ nodeId: node.nodeId, action: "revoke" })}
											busy={revokingId === node.nodeId}
											ariaLabel={`吊销设备 ${node.deviceLabel ?? node.nodeId}`}
											data-revoke-node={node.nodeId}
										>
											吊销
										</Button>
									) : canRemove ? confirmAction?.nodeId === node.nodeId && confirmAction.action === "remove" ? (
										<div className="ldk-node-confirm">
											<Button variant="danger" onClick={() => { setConfirmAction(null); void handleRemove(node.nodeId); }}>确认移除</Button>
											<Button variant="secondary" onClick={() => setConfirmAction(null)}>取消</Button>
										</div>
									) : (
										<Button
											variant="secondary"
											onClick={() => setConfirmAction({ nodeId: node.nodeId, action: "remove" })}
											busy={removingId === node.nodeId}
											ariaLabel={`移除设备 ${node.deviceLabel ?? node.nodeId}`}
											data-remove-node={node.nodeId}
										>
											移除
										</Button>
									) : null}
								</li>
							);
						})}
					</ul>
				)}
			</div>}
		</section>
	);
}
