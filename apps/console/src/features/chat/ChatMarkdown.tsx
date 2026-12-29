import type { InlineRefMenu } from "@/ui/feedback/InlineRefMenu.tsx";
import type { TurnTraceBlock } from "@/ui/feedback/TurnTraceBlock.tsx";
import type { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import type { MessageBody as ChatMessageBody } from "./MessageBody.tsx";
import { lazyWithReload } from "@/ui/lazy-with-reload.ts";
import { createElement, Suspense, type ComponentProps } from "react";

type Body = typeof ChatMessageBody;
let loadedBody: Body | undefined;
async function loadBody() {
	const { MessageBody } = await import("./MessageBody.tsx");
	loadedBody = MessageBody;
	return { default: MessageBody };
}
const LazyBody = lazyWithReload(loadBody);
export function MessageBody(props: ComponentProps<Body>) {
	return createElement(loadedBody ?? LazyBody, props);
}

type Renderer = typeof MarkdownView;
type TraceView = typeof TurnTraceBlock;
type RefMenuView = typeof InlineRefMenu;

let loaded: Renderer | undefined;
let loadedTrace: TraceView | undefined;
let loadedRefMenu: RefMenuView | undefined;

async function loadMarkdownOnly() {
	const { MarkdownView } = await import("@/ui/markdown/MarkdownView.tsx");
	loaded = MarkdownView;
	return { default: MarkdownView };
}

async function loadTraceOnly() {
	const { TurnTraceBlock } = await import("@/ui/feedback/TurnTraceBlock.tsx");
	loadedTrace = TurnTraceBlock;
	return { default: TurnTraceBlock };
}

async function loadRefMenuOnly() {
	const { InlineRefMenu } = await import("@/ui/feedback/InlineRefMenu.tsx");
	loadedRefMenu = InlineRefMenu;
	return { default: InlineRefMenu };
}

export async function preloadChatMarkdown() {
	const [md] = await Promise.all([loadMarkdownOnly(), loadBody(), loadTraceOnly(), loadRefMenuOnly()]);
	return md;
}

const LazyRenderer = lazyWithReload(loadMarkdownOnly);
const LazyTrace = lazyWithReload(loadTraceOnly);
const LazyRefMenu = lazyWithReload(loadRefMenuOnly);

// An idle or route preload can finish before the first row mounts. In that
// case even one Suspense frame would throw off the list's initial measurement.
// createElement keeps the cached value a component even if React Compiler
// propagates a lowercase cache identifier through a local JSX alias.
export function ChatMarkdown(props: ComponentProps<Renderer>) {
	return createElement(loaded ?? LazyRenderer, props);
}

export function ChatTurnTraceBlock(props: ComponentProps<TraceView>) {
	if (loadedTrace) return createElement(loadedTrace, props);
	return <Suspense fallback={null}><LazyTrace {...props} /></Suspense>;
}

export function ChatInlineRefMenu(props: ComponentProps<RefMenuView>) {
	if (props.items.length === 0) return null;
	if (loadedRefMenu) return createElement(loadedRefMenu, props);
	return <Suspense fallback={null}><LazyRefMenu {...props} /></Suspense>;
}
