import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clearLocalBlobCache,
	evictLocalBlob,
	registerLocalBlob,
	registerLocalImageDimensions,
	resolveLocalBlobUrl,
	resolveLocalImageDimensions,
} from "@/core/state/local-blob-cache.ts";

describe("local-blob-cache", () => {
	afterEach(() => {
		clearLocalBlobCache();
		vi.restoreAllMocks();
	});

	it("resolves registered server URLs to local blob URLs and falls back for unknown URLs", () => {
		registerLocalBlob("/api/images/abc", "blob:http://localhost/111");
		expect(resolveLocalBlobUrl("/api/images/abc")).toBe("blob:http://localhost/111");
		expect(resolveLocalBlobUrl("/api/images/other")).toBe("/api/images/other");
	});

	it("evicts oldest entries past the 64-entry cap and revokes evicted blob URLs", () => {
		const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
		for (let i = 0; i < 66; i += 1) {
			registerLocalBlob(`/api/images/${i}`, `blob:http://localhost/${i}`);
		}
		expect(revokeSpy).toHaveBeenCalledWith("blob:http://localhost/0");
		expect(revokeSpy).toHaveBeenCalledWith("blob:http://localhost/1");
		expect(resolveLocalBlobUrl("/api/images/0")).toBe("/api/images/0");
		expect(resolveLocalBlobUrl("/api/images/65")).toBe("blob:http://localhost/65");
	});

	it("stores, resolves, and clears natural image dimensions alongside blob URLs", () => {
		registerLocalBlob("/api/images/shot-1", "blob:http://localhost/shot-1", { width: 1600.4, height: 900.2 });
		expect(resolveLocalImageDimensions("/api/images/shot-1")).toEqual({ width: 1600, height: 900 });
		expect(resolveLocalImageDimensions("https://example.com/api/images/shot-1?v=1")).toEqual({ width: 1600, height: 900 });

		registerLocalImageDimensions("/api/images/invalid", { width: 0, height: -5 });
		expect(resolveLocalImageDimensions("/api/images/invalid")).toBeNull();

		evictLocalBlob("/api/images/shot-1");
		expect(resolveLocalImageDimensions("/api/images/shot-1")).toBeNull();
	});
});
