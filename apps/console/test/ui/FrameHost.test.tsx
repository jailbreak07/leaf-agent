// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as rum from "@/core/telemetry/rum.ts";
import { readingKey, savePreview } from "@/core/state/reading-memory.ts";
import { FrameHost } from "@/ui/frame/FrameHost.tsx";

describe("FrameHost", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("enforces sandbox='allow-scripts allow-downloads' without allow-same-origin and no-referrer", () => {
    act(() => {
      root.render(<FrameHost title="HTML 预览" srcDoc="<p>hello</p>" />);
    });

    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    const sandbox = iframe?.getAttribute("sandbox") ?? "";
    expect(sandbox).toBe("allow-scripts allow-downloads");
    expect(sandbox).not.toContain("allow-same-origin");
    expect(sandbox).not.toContain("allow-top-navigation");
    expect(sandbox).not.toContain("allow-popups");
    expect(sandbox).not.toContain("allow-forms");
    expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer");
  });

  it("keeps only the last painted document during swaps and forwards errors solely from the incoming sandbox", () => {
    const error = vi.spyOn(rum, "recordRumError").mockImplementation(() => {});
    const show = (title: string) => {
      act(() => root.render(<FrameHost title={title} srcDoc={`<p>${title}</p>`} />));
      return container.querySelector<HTMLIFrameElement>(`iframe[title="${title}"]`)!;
    };
    const report = (source: Window | null, origin = "null") => act(() => {
      window.dispatchEvent(new MessageEvent("message", { source, origin,
        data: { type: "leaf:frame-error", name: "TypeError", message: "test", source: "index.js", lineno: 3 } }));
    });
    try {
      const first = show("first");
      act(() => first.dispatchEvent(new Event("load")));
      const skipped = show("skipped"), last = show("last");
      expect(skipped.isConnected).toBe(false);
      expect(first.isConnected).toBe(true);
      expect(first.hasAttribute("inert")).toBe(true);
      expect(first.srcdoc).toContain("first");
      report(first.contentWindow);
      report(window);
      report(last.contentWindow, location.origin);
      expect(error).not.toHaveBeenCalled();
      report(last.contentWindow);
      expect(error).toHaveBeenCalledExactlyOnceWith("artifact-frame", { name: "TypeError", message: "test" }, "index.js", 3);
      act(() => last.dispatchEvent(new Event("load")));
      expect(first.isConnected).toBe(false);
      expect(container.querySelector("iframe")).toBe(last);
      expect(last.hasAttribute("inert")).toBe(false);
    } finally { error.mockRestore(); }
  });

  it("reveals only the incoming srcDoc on first contentful paint and challenges it only on load", () => {
    const shown = vi.fn();
    const show = (name: string) => {
      act(() => root.render(<FrameHost title={name} srcDoc={`<p>${name}</p>`} fillHeight onFrameLoad={shown} />));
      return container.querySelector<HTMLIFrameElement>("iframe")!;
    };
    const paint = (source: Window | null, origin = "null") => act(() => {
      window.dispatchEvent(new MessageEvent("message", { source, origin, data: { type: "leaf:frame-painted" } }));
    });
    const first = show("first");
    act(() => first.dispatchEvent(new Event("load")));
    shown.mockClear();
    const next = show("next"), win = next.contentWindow!;
    const post = vi.spyOn(win, "postMessage");
    paint(first.contentWindow);
    paint(window);
    paint(win, location.origin);
    expect(shown).not.toHaveBeenCalled();
    expect(first.isConnected).toBe(true);
    paint(win);
    paint(win);
    expect(first.isConnected).toBe(false);
    expect(shown).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
    act(() => next.dispatchEvent(new Event("load")));
    paint(win);
    expect(shown).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ leaf: "challenge" }), "*");
  });

  it("reports the timeout reveal once and waits for native load to challenge the frame", () => {
    vi.useFakeTimers();
    try {
      const shown = vi.fn();
      const show = (doc: string, title = doc) => {
        act(() => root.render(<FrameHost title={title} srcDoc={doc} fillHeight onFrameLoad={shown} />));
        return container.querySelector("iframe")!;
      };
      const first = show("first");
      act(() => first.dispatchEvent(new Event("load")));
      shown.mockClear();
      const second = show("second");
      const post = vi.spyOn(second.contentWindow!, "postMessage");
      act(() => { vi.advanceTimersByTime(400); });
      expect(show("second", "renamed")).toBe(second);
      expect(first.isConnected).toBe(true);
      expect(second.hasAttribute("inert")).toBe(true);
      act(() => { vi.advanceTimersByTime(200); });
      expect(first.isConnected).toBe(false);
      expect(second.hasAttribute("inert")).toBe(false);
      expect(shown).toHaveBeenCalledTimes(1);
      expect(post).not.toHaveBeenCalled();
      act(() => second.dispatchEvent(new Event("load")));
      expect(shown).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ leaf: "challenge" }), "*");
    } finally { vi.useRealTimers(); }
  });

  it("keeps a saved reading position on the normal load path", () => {
    const shown = vi.fn(), sourceId = "/book.html", session = readingKey(), preview = "html:" + sourceId;
    savePreview(session, preview, 450);
    try {
      act(() => root.render(<FrameHost title="book" sourceId={sourceId} srcDoc="<p>book</p>" fillHeight onFrameLoad={shown} />));
      const frame = container.querySelector("iframe")!, source = frame.contentWindow!;
      const post = vi.spyOn(source, "postMessage");
      act(() => { window.dispatchEvent(new MessageEvent("message", { source, origin: "null", data: { type: "leaf:frame-painted" } })); });
      expect(shown).not.toHaveBeenCalled();
      act(() => frame.dispatchEvent(new Event("load")));
      expect(shown).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledWith(expect.objectContaining({ scrollTop: 450 }), "*");
    } finally { savePreview(session, preview, 0); }
  });

  it("issues unilateral challenge on load, accepts valid resize, and circuit-breaks on forged key", () => {
    const onTamper = vi.fn();
    act(() => {
      root.render(
        <FrameHost
          title="HTML 预览"
          srcDoc="<p>payload</p>"
          capability="cap-test"
          onTamper={onTamper}
        />,
      );
    });

    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    const frameWin = iframe?.contentWindow;
    expect(frameWin).not.toBeNull();

    const postMessageSpy = vi.spyOn(frameWin as Window, "postMessage");

    act(() => {
      iframe?.dispatchEvent(new Event("load"));
    });

    expect(postMessageSpy).toHaveBeenCalledTimes(1);
    const challenge = postMessageSpy.mock.calls[0]?.[0] as {
      leaf: string;
      piplus: string;
      key: string;
      cap: string;
    };
    expect(challenge.leaf).toBe("challenge");
    expect(challenge.piplus).toBe("challenge");
    expect(challenge.cap).toBe("cap-test");
    expect(typeof challenge.key).toBe("string");
    expect(challenge.key.length).toBeGreaterThan(8);

    // Valid resize updates height (canonical `leaf` envelope)
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: frameWin,
          origin: "null",
          data: {
            leaf: "resize",
            key: challenge.key,
            cap: "cap-test",
            height: 512,
          },
        }),
      );
    });
    expect(iframe?.style.height).toBe("512px");

    // Forged key triggers tamper circuit-break
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: frameWin,
          origin: "null",
          data: {
            leaf: "document",
            key: "forged-key",
            cap: "cap-test",
          },
        }),
      );
    });

    expect(container.querySelector("iframe")).toBeNull();
    const alert = container.querySelector("[data-frame-stopped]");
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain("页面验证失败，已停止显示");
    expect(onTamper).toHaveBeenCalledTimes(1);

    const reloadBtn = container.querySelector("button");
    expect(reloadBtn?.textContent).toContain("重新加载");
    act(() => {
      reloadBtn?.click();
    });

    expect(container.querySelector("[data-frame-stopped]")).toBeNull();
    expect(container.querySelector("iframe")).not.toBeNull();
  });

  it("strips unsafe javascript: and protocol-relative // src URLs while allowing single-slash paths", () => {
    act(() => {
      root.render(<FrameHost title="不安全链接" src="javascript:alert(1)" />);
    });
    expect(container.querySelector("iframe")?.getAttribute("src")).toBeNull();

    act(() => {
      root.render(<FrameHost title="协议相对链接" src="//evil.com/phish.html" />);
    });
    expect(container.querySelector("iframe")?.getAttribute("src")).toBeNull();

    act(() => {
      root.render(<FrameHost title="站内路径" src="/api/artifacts/1/view" />);
    });
    expect(container.querySelector("iframe")?.getAttribute("src")).toBe("/api/artifacts/1/view");
  });

  it("issues challenge at most once per reloadNonce even if load fires again", () => {
    act(() => {
      root.render(<FrameHost title="单次挑战" srcDoc="<p>v1</p>" capability="cap-once" />);
    });

    const iframe = container.querySelector("iframe");
    const frameWin = iframe?.contentWindow;
    expect(frameWin).not.toBeNull();
    const postMessageSpy = vi.spyOn(frameWin as Window, "postMessage");

    act(() => {
      iframe?.dispatchEvent(new Event("load"));
      iframe?.dispatchEvent(new Event("load"));
      iframe?.dispatchEvent(new Event("load"));
    });

    expect(postMessageSpy).toHaveBeenCalledTimes(1);
  });

  it("preserves the srcDoc and bridge when only the title, fallback URL and callbacks change", () => {
    const onTamper1 = vi.fn();
    const onTamper2 = vi.fn();

    act(() => {
      root.render(
        <FrameHost
          title="重渲染保活"
          src="/fallback-a"
          srcDoc="<p>alive</p>"
          capability="cap-rerender"
          onTamper={onTamper1}
        />,
      );
    });

    const iframe = container.querySelector("iframe");
    const frameWin = iframe?.contentWindow;
    expect(frameWin).not.toBeNull();
    const postMessageSpy = vi.spyOn(frameWin as Window, "postMessage");

    act(() => {
      iframe?.dispatchEvent(new Event("load"));
    });
    expect(postMessageSpy).toHaveBeenCalledTimes(1);
    const challenge = postMessageSpy.mock.calls[0]?.[0] as { key: string };

    const changes = new MutationObserver(() => {});
    changes.observe(iframe!, { attributeFilter: ["src", "srcdoc"] });
    act(() => {
      root.render(
        <FrameHost
          title="Updated"
          src="/fallback-b"
          srcDoc="<p>alive</p>"
          capability="cap-rerender"
          onTamper={onTamper2}
        />,
      );
    });
    expect(container.querySelector("iframe")).toBe(iframe);
    expect(iframe?.contentWindow).toBe(frameWin);
    expect(iframe?.title).toBe("Updated");
    expect(changes.takeRecords()).toHaveLength(0);
    changes.disconnect();

    // Bridge must still accept messages using the original challenge key
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: frameWin,
          origin: "null",
          data: {
            leaf: "resize",
            key: challenge.key,
            cap: "cap-rerender",
            height: 640,
          },
        }),
      );
    });
    expect(iframe?.style.height).toBe("640px");
  });

  it("fills 100% available height in fillHeight mode and ignores shrinking resize messages", () => {
    act(() => {
      root.render(
        <FrameHost
          title="全高 HTML 交付物"
          srcDoc="<p>full height</p>"
          capability="cap-fill"
          fillHeight
        />,
      );
    });

    const host = container.querySelector<HTMLDivElement>("[data-frame-host]");
    const iframe = container.querySelector("iframe");
    expect(host?.getAttribute("data-frame-fill")).toBe("true");
    expect(host?.className).toContain("flex-1");
    expect(host?.className).toContain("min-h-0");
    expect(host?.className).not.toContain("min-h-[240px]");
    expect(host?.className).toContain("h-full");
    expect(iframe?.className).toContain("flex-1");
    expect(iframe?.className).toContain("min-h-0");
    expect(iframe?.className).not.toContain("min-h-[240px]");
    expect(iframe?.style.minHeight).toBe("");
    expect(iframe?.className).toContain("h-full");
    expect(iframe?.style.height).toBe("");

    const frameWin = iframe?.contentWindow;
    expect(frameWin).not.toBeNull();
    const postMessageSpy = vi.spyOn(frameWin as Window, "postMessage");
    act(() => {
      iframe?.dispatchEvent(new Event("load"));
    });
    const challenge = postMessageSpy.mock.calls[0]?.[0] as { key: string };

    // A short resize message must not clamp/truncate fillHeight iframe height
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: frameWin,
          origin: "null",
          data: {
            leaf: "resize",
            key: challenge.key,
            cap: "cap-fill",
            height: 260,
          },
        }),
      );
    });
    expect(iframe?.style.height).toBe("");
  });

  it("blocks openLink when iframe is not activeElement even with active parent userActivation, and allows when focused + active gesture", () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    try {
      act(() => {
        root.render(<FrameHost title="外链安全测试" srcDoc="<p>link</p>" capability="cap-link" />);
      });
      const iframe = container.querySelector("iframe")!;
      const frameWin = iframe.contentWindow as Window;
      const postMessageSpy = vi.spyOn(frameWin, "postMessage");
      act(() => {
        iframe.dispatchEvent(new Event("load"));
      });
      const challenge = postMessageSpy.mock.calls[0]?.[0] as { key: string };

      const sendOpenLink = (url: string) =>
        act(() => {
          window.dispatchEvent(
            new MessageEvent("message", {
              source: frameWin,
              origin: "null",
              data: { leaf: "openLink", key: challenge.key, cap: "cap-link", url },
            }),
          );
        });

      // Parent-window click activates userActivation, while focus stays outside the iframe -> MUST block.
      vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true, hasBeenActive: true } });
      const outsideBtn = document.createElement("button");
      document.body.appendChild(outsideBtn);
      outsideBtn.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      act(() => outsideBtn.focus());
      expect(document.activeElement).toBe(outsideBtn);
      sendOpenLink("https://evil.example/phish");
      expect(openSpy).not.toHaveBeenCalled();

      // Genuine click inside the iframe: focused + active gesture + valid https URL -> allowed.
      act(() => iframe.focus());
      expect(document.activeElement).toBe(iframe);
      sendOpenLink("https://example.com/docs");
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(openSpy).toHaveBeenCalledWith("https://example.com/docs", "_blank", "noopener,noreferrer");

      // Focused iframe + unsafe protocol -> still blocked.
      sendOpenLink("javascript:alert(1)");
      expect(openSpy).toHaveBeenCalledTimes(1);

      // Focused iframe without active gesture -> still blocked.
      vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: false, hasBeenActive: true } });
      sendOpenLink("https://example.com/no-gesture");
      expect(openSpy).toHaveBeenCalledTimes(1);
      outsideBtn.remove();
    } finally {
      vi.unstubAllGlobals();
      openSpy.mockRestore();
    }
  });
});
