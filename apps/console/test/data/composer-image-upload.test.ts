// @vitest-environment jsdom
import { clearLocalBlobCache, createLocalBlobUrl, resolveLocalImageDimensions } from "@/core/state/local-blob-cache.ts";
import { uploadComposerFile } from "@/data/upload-attachment.ts";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
	clearLocalBlobCache();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const screenshot = () => new File(["small"], "Retina.PNG", { type: "image/png" });
const posted: File[] = [];
const upload: typeof fetch = async (url, init) => {
	expect(url).toBe("/api/images");
	posted.push(init!.body as File);
	return Response.json({ url: "/api/images/converted" });
};

function canvas(output: (width: number, quality?: number) => Blob | null) {
	const drawImage = vi.fn();
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
	vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (this: HTMLCanvasElement, callback, _type, quality) {
		callback(output(this.width, quality));
	});
	return drawImage;
}

it("checks dimensions even on compact PNGs and uses area-estimated <=3-pass WebP compression", async () => {
	const bitmap = { width: 4096, height: 2304, close: vi.fn() };
	vi.stubGlobal("createImageBitmap", async () => bitmap);
	const qualities: Array<number | undefined> = [];
	const draw = canvas((width, quality) => {
		qualities.push(quality);
		return new Blob([new Uint8Array(width === 2048 ? 530_000 : 400_000)], { type: "image/webp" });
	});
	const result = await uploadComposerFile(screenshot(), upload);
	expect(draw.mock.calls.length).toBeLessThanOrEqual(3);
	expect(draw.mock.calls.map(call => call.slice(3))).toEqual([[2048, 1152], [1740, 979]]);
	expect(qualities).toEqual([0.86, 0.72]);
	expect(bitmap.close).toHaveBeenCalledOnce();
	expect(result.name).toBe("Retina.webp");
	expect(posted.at(-1)?.size).toBe(400_000);
	expect(resolveLocalImageDimensions("/api/images/converted")).toEqual({ width: 1740, height: 979 });
});

it.each([1, 2])("bounds parallel bitmap decodes to %i and releases the slots after a batch", async limit => {
	vi.stubGlobal("matchMedia", () => ({ matches: limit === 1 }));
	let active = 0, peak = 0;
	const decode = vi.fn(async () => {
		peak = Math.max(peak, ++active);
		await new Promise(resolve => setTimeout(resolve, 5));
		return { width: 320, height: 180, close: () => { active--; } };
	});
	vi.stubGlobal("createImageBitmap", decode);
	await Promise.all(Array.from({ length: 5 }, () => uploadComposerFile(screenshot(), upload)));
	await uploadComposerFile(screenshot(), upload);
	expect(decode).toHaveBeenCalledTimes(6);
	expect(peak).toBe(limit);
	expect(active).toBe(0);
});

it("prefers OffscreenCanvas when available and converges huge 4MB outputs within 3 passes", async () => {
	const bitmap = { width: 4000, height: 3000, close: vi.fn() };
	vi.stubGlobal("createImageBitmap", async () => bitmap);
	const domGetContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext");
	const offscreenDraws: Array<[number, number]> = [];
	const convertCalls: Array<{ type?: string; quality?: number }> = [];
	class MockOffscreenCanvas {
		width: number;
		height: number;
		constructor(w: number, h: number) { this.width = w; this.height = h; }
		getContext() {
			return {
				imageSmoothingEnabled: false,
				imageSmoothingQuality: "low",
				drawImage: (_img: unknown, _x: number, _y: number, w: number, h: number) => { offscreenDraws.push([w, h]); },
			};
		}
		async convertToBlob(opts: { type?: string; quality?: number }) {
			convertCalls.push(opts);
			const size = this.width > 900 ? 4_000_000 : 320_000;
			return new Blob([new Uint8Array(size)], { type: "image/webp" });
		}
	}
	vi.stubGlobal("OffscreenCanvas", MockOffscreenCanvas);
	const result = await uploadComposerFile(screenshot(), upload);
	expect(domGetContext).not.toHaveBeenCalled();
	expect(offscreenDraws.length).toBe(2);
	expect(offscreenDraws[0]).toEqual([2048, 1536]);
	expect(offscreenDraws[1]![0]).toBeLessThanOrEqual(900);
	expect(convertCalls.length).toBeLessThanOrEqual(3);
	expect(result.name).toBe("Retina.webp");
	expect(resolveLocalImageDimensions("/api/images/converted")).toEqual({ width: offscreenDraws[1]![0], height: offscreenDraws[1]![1] });
});

it("falls back to HTMLImageElement and handles a WebP request returning transparent PNG", async () => {
	vi.stubGlobal("createImageBitmap", async () => { throw new TypeError("decoder unavailable"); });
	const revoke = vi.fn();
	vi.stubGlobal("URL", class extends URL {
		static override createObjectURL() { return "blob:preview"; }
		static override revokeObjectURL = revoke;
	});
	vi.spyOn(HTMLImageElement.prototype, "src", "set").mockImplementation(function (this: HTMLImageElement, src) {
		expect(src).toBe("blob:preview");
		Object.defineProperties(this, { naturalWidth: { value: 3000 }, naturalHeight: { value: 1500 } });
		this.dispatchEvent(new Event("load"));
	});
	const draw = canvas(width => new Blob([new Uint8Array(width > 1600 ? 700_000 : 200_000)], { type: "image/png" }));
	await uploadComposerFile(new File(["raw"], "shot.bmp", { type: "image/bmp" }), upload);
	expect(draw.mock.calls.length).toBeLessThanOrEqual(3);
	expect(draw.mock.calls[0]?.slice(3)).toEqual([2048, 1024]);
	expect(draw.mock.calls.at(-1)?.[3]).toBeLessThanOrEqual(1600);
	expect(posted.at(-1)?.name).toBe("shot.png");
	expect(revoke).toHaveBeenCalledWith("blob:preview");
});

it("preserves small animations and lets Gateway handle an unsupported camera format or a hanging decoder", async () => {
	vi.useFakeTimers();
	const decode = vi.fn(() => new Promise(() => {}));
	vi.stubGlobal("createImageBitmap", decode);
	const gif = new File(["GIF89a"], "clip.gif", { type: "image/gif" });
	await uploadComposerFile(gif, upload);
	expect(decode).not.toHaveBeenCalled();
	expect(posted.at(-1)).toBe(gif);
	const heic = new File(["raw"], "camera.HEIC");
	const done = uploadComposerFile(heic, upload);
	await vi.advanceTimersByTimeAsync(10_000);
	await done;
	expect(decode).toHaveBeenCalledWith(heic);
	expect(posted.at(-1)).toBe(heic);
	expect(createLocalBlobUrl(heic)).toBeNull();
	expect(vi.getTimerCount()).toBe(0);
});

it.each([
	[401, "登录状态已失效，请刷新页面重新登录后重试"],
	[403, "请求被网关安全策略拦截（403），请检查反向代理配置或刷新页面重试"],
	[409, "页面状态已更新，请刷新页面后重试"],
	[413, "文件超出服务端上限，请重试"],
	[415, "无法识别该图片内容，请换一张图片重试"],
	[502, "附件上传失败（网络或服务异常），请点击重试"],
	[0, "附件上传失败（网络或服务异常），请点击重试"],
] as const)("reports upload status %i even without a JSON response", async (status, message) => {
	await expect(uploadComposerFile(screenshot(), async () => {
		if (!status) throw new TypeError("Failed to fetch");
		return new Response("proxy error", { status });
	})).rejects.toThrow(message);
});

it("parses Retry-After on HTTP 429 for >=512 KiB XHR uploads", async () => {
	let retryAfterValue = "17";
	class Mock429Xhr {
		status = 429;
		responseText = JSON.stringify({ code: "RATE_LIMITED", error: "Too many requests" });
		withCredentials = false;
		upload = { onprogress: null as ((ev: { lengthComputable: boolean; loaded: number }) => void) | null };
		onload: (() => void) | null = null;
		onerror: (() => void) | null = null;
		onabort: (() => void) | null = null;
		open() {}
		setRequestHeader() {}
		getResponseHeader(name: string) { return name.toLowerCase() === "retry-after" ? retryAfterValue : null; }
		abort() {}
		send() { queueMicrotask(() => this.onload?.()); }
	}
	// Plain non-mock fetch so canUseProgressXhr() exercises uploadWithProgressXhr
	vi.stubGlobal("fetch", async () => new Response("unused", { status: 200 }));
	vi.stubGlobal("XMLHttpRequest", Mock429Xhr);

	const bigFile = new File([new Uint8Array(600 * 1024)], "archive.bin", { type: "application/octet-stream" });
	await expect(uploadComposerFile(bigFile)).rejects.toThrow("文件上传过于频繁，请 17 秒后重试");

	retryAfterValue = new Date(Date.now() + 9_400).toUTCString();
	await expect(uploadComposerFile(bigFile)).rejects.toThrow(/文件上传过于频繁，请 (?:9|10) 秒后重试/);
});
