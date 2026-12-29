import type net from "node:net";
import { createNdjsonChunkHandler } from "../../platform/src/stream-lines.ts";

export const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export interface NdjsonLineReaderOptions {
	onLine: (line: string) => void;
	onOversized: () => void;
	isStopped?: () => boolean;
	maxFrameBytes?: number;
}

export function attachNdjsonLineReader(
	socket: net.Socket,
	options: NdjsonLineReaderOptions,
): void {
	socket.on("data", createNdjsonChunkHandler({
		onLine: options.onLine,
		isStopped: options.isStopped,
		limit: {
			maxFrameBytes: options.maxFrameBytes ?? MAX_FRAME_BYTES,
			onOversized: options.onOversized,
		},
	}));
}

export function readRequestFrames(socket: net.Socket, onLine: (line: string) => void): void {
	socket.setEncoding("utf8");
	let rejectedOversized = false;

	const rejectOversizedFrame = () => {
		if (rejectedOversized) return;
		rejectedOversized = true;
		socket.pause();
		if (socket.destroyed) return;
		const frame = `${JSON.stringify({
			id: "unknown",
			ok: false,
			error: { code: "FRAME_TOO_LARGE", message: "NDJSON frame exceeded maximum allowed size" },
		})}\n`;
		const fallbackTimer = setTimeout(() => {
			if (!socket.destroyed) socket.destroy();
		}, 250);
		fallbackTimer.unref();
		socket.once("close", () => clearTimeout(fallbackTimer));
		if (socket.writableEnded) {
			socket.destroy();
		} else {
			socket.end(frame);
		}
	};

	attachNdjsonLineReader(socket, {
		onLine,
		onOversized: rejectOversizedFrame,
		isStopped: () => rejectedOversized,
	});
}
