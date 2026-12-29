import { ManagedOnboardingTour } from "./ManagedOnboardingTour.tsx";

const capabilities = [
	["连着发，并行干", "不用等上一句回完，多条任务连着发，后台自动拆给多个助手同时推进。"],
	["记忆互通，自动挑模型", "交代过的背景和偏好跨模型共享，写方案、查资料、做页面自动调度最擅长的模型。"],
	["关掉网页接着跑", "耗时任务在后台持续跑完，出结果或需要你拍板时自动收进左侧「待处理」。"],
] as const;

export default function ManagedRuntimeWelcome() {
	return <section data-managed-runtime-welcome="">
		<header>
			<h2>有什么活，直接一股脑交代进来</h2>
			<p>像平时聊天一样交代任务，后台会自动组队、跨模型共享记忆并持续推进。</p>
			<ManagedOnboardingTour />
		</header>
		<ol>{capabilities.map(([title, body], index) =>
			<li key={title}>
				<span aria-hidden="true">0{index + 1}</span>
				<h3>{title}</h3>
				<p>{body}</p>
			</li>
		)}</ol>
	</section>;
}
