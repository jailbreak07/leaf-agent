// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FrameHost } from "@/ui/frame/FrameHost.tsx";

type Posted = Record<string, unknown> & { key?: string };

describe("FrameHost theme snapshot sync + click-to-draft bridge", () => {
  let container: HTMLDivElement;
  let root: Root;
  const html = document.documentElement;

  beforeEach(() => {
    html.setAttribute("data-theme", "light");
    html.setAttribute("data-skin", "estuary");
    html.style.setProperty("--sheet", "rgb(255, 255, 255)");
    html.style.setProperty("--ink", "rgb(27, 27, 26)");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    html.removeAttribute("data-theme");
    html.removeAttribute("data-skin");
    html.removeAttribute("style");
    vi.unstubAllGlobals();
  });

  function mount(props: Partial<Parameters<typeof FrameHost>[0]> = {}) {
    act(() => {
      root.render(<FrameHost title="HTML 预览" srcDoc="<p>payload</p>" capability="cap-d" fillHeight {...props} />);
    });
    const iframe = container.querySelector("iframe")!;
    const frameWin = iframe.contentWindow as Window;
    const spy = vi.spyOn(frameWin, "postMessage");
    act(() => {
      iframe.dispatchEvent(new Event("load"));
    });
    const challenge = spy.mock.calls[0]?.[0] as Posted;
    const send = (data: Record<string, unknown>) =>
      act(() => {
        window.dispatchEvent(new MessageEvent("message", { source: frameWin, origin: "null", data }));
      });
    const flush = async () => {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
    };
    /** A real click inside the artifact: live user activation AND the iframe owns host focus. */
    const grantGesture = () => {
      vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true, hasBeenActive: true } });
      act(() => iframe.focus());
    };
    return { iframe, frameWin, spy, challenge, send, flush, grantGesture };
  }

  it("includes theme, skin and computed token snapshot in the unilateral challenge, keeping sandbox isolation", () => {
    html.setAttribute("data-theme", "dark");
    html.setAttribute("data-skin", "iris");
    const { iframe, challenge } = mount();
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-downloads");
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(challenge.leaf).toBe("challenge");
    expect(challenge.piplus).toBe("challenge");
    expect(challenge.cap).toBe("cap-d");
    expect(challenge.theme).toBe("dark");
    expect(challenge.skin).toBe("iris");
    const tokens = challenge.tokens as Record<string, string>;
    expect(tokens["--sheet"]).toContain("255");
    expect(tokens["--ink"]).toContain("27");
  });

  it("pushes live { leaf: 'theme' } updates when host theme or skin changes and stops after unmount", async () => {
    const { spy, challenge, flush } = mount();
    expect(spy).toHaveBeenCalledTimes(1);

    act(() => {
      html.setAttribute("data-theme", "dark");
      html.setAttribute("data-skin", "estuary");
    });
    await flush();
    expect(spy).toHaveBeenCalledTimes(2); // coalesced into a single push
    expect(spy.mock.calls[1]?.[0]).toMatchObject({
      leaf: "theme",
      piplus: "theme",
      key: challenge.key,
      cap: "cap-d",
      theme: "dark",
      skin: "estuary",
    });
    expect((spy.mock.calls[1]?.[0] as Posted).tokens).toBeTypeOf("object");

    act(() => {
      root.unmount();
    });
    root = createRoot(container);
    html.setAttribute("data-theme", "light");
    await flush();
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("routes verified 'draft' messages to onDraft and replies with draftResult (canonical + legacy piplus alias)", async () => {
    const onDraft = vi.fn().mockResolvedValue({ ok: true, status: "replaced" });
    const { spy, challenge, send, flush, grantGesture } = mount({ onDraft, issueId: "I3514" });
    grantGesture();

    send({ leaf: "draft", key: challenge.key, cap: "cap-d", id: "d-1", text: "选择：方案 A" });
    await flush();
    expect(onDraft).toHaveBeenCalledTimes(1);
    expect(onDraft.mock.calls[0]?.[0]).toMatchObject({
      draftId: "d-1",
      text: "选择：方案 A",
      mode: "replace_block",
      issueId: "I3514",
    });
    expect(spy).toHaveBeenLastCalledWith(
      { leaf: "draftResult", piplus: "draftResult", key: challenge.key, id: "d-1", ok: true, status: "replaced" },
      "*",
    );

    onDraft.mockResolvedValueOnce({ ok: true, status: "appended_after_user_edit" });
    send({ leaf: "draft", key: challenge.key, cap: "cap-d", id: "d-2", text: "补充", mode: "append" });
    await flush();
    expect(onDraft.mock.calls[1]?.[0]).toMatchObject({ draftId: "d-2", mode: "append" });
    expect(spy).toHaveBeenLastCalledWith(
      expect.objectContaining({ leaf: "draftResult", id: "d-2", ok: true, status: "appended_after_user_edit" }),
      "*",
    );
  });

  it("forwards a stable artifact sourceId (not the per-mount frame id) across remounts / reload nonces", async () => {
    const onDraft = vi.fn().mockReturnValue({ ok: true, status: "appended", selected: true });
    const toggle = { leaf: "draft", cap: "cap-d", text: "选 A", mode: "toggle", itemId: "opt-a" };
    const first = mount({ onDraft, srcDoc: undefined, src: "/files/plan.html?reloadNonce=0" });
    first.grantGesture();
    first.send({ ...toggle, key: first.challenge.key, id: "t-1" });
    await first.flush();
    act(() => root.unmount());
    root = createRoot(container);
    const second = mount({ onDraft, srcDoc: undefined, src: "/files/plan.html?reloadNonce=1" });
    second.grantGesture();
    second.send({ ...toggle, key: second.challenge.key, id: "t-2" });
    await second.flush();
    const [a, b] = onDraft.mock.calls.map((c) => c[0] as { frameId: string; sourceId: string });
    expect(a!.sourceId).toBe("/files/plan.html");
    expect(b!.sourceId).toBe(a!.sourceId);
    expect(b!.frameId).not.toBe(a!.frameId);
    // An explicit artifact ref wins over the src.
    act(() => root.unmount());
    root = createRoot(container);
    const third = mount({ onDraft, srcDoc: undefined, src: "/blob/xyz", sourceId: "out/plan.html" });
    third.grantGesture();
    third.send({ ...toggle, key: third.challenge.key, id: "t-3" });
    await third.flush();
    expect((onDraft.mock.calls[2]?.[0] as { sourceId: string }).sourceId).toBe("/out/plan.html");
  });

  it("rejects drafts without a user gesture or without a host handler (never auto-prefill)", async () => {
    vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: false, hasBeenActive: false } });
    const onDraft = vi.fn().mockReturnValue({ ok: true, status: "replaced" });
    const first = mount({ onDraft });
    first.send({ leaf: "draft", key: first.challenge.key, cap: "cap-d", id: "auto", text: "on-load prefill" });
    await first.flush();
    expect(onDraft).not.toHaveBeenCalled();
    expect(first.spy).toHaveBeenLastCalledWith(
      expect.objectContaining({ leaf: "draftResult", id: "auto", ok: false, status: "rejected", error: "no_user_gesture" }),
      "*",
    );
    vi.unstubAllGlobals();

    act(() => {
      root.unmount();
    });
    root = createRoot(container);
    const second = mount();
    second.grantGesture();
    second.send({ leaf: "draft", key: second.challenge.key, cap: "cap-d", id: "nohandler", text: "x" });
    await second.flush();
    expect(second.spy).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "nohandler", ok: false, status: "rejected", error: "unsupported" }),
      "*",
    );
  });

  it("never borrows outer user activation when unfocused, even past 5.5s or with forged gestureAt", async () => {
    const onDraft = vi.fn().mockReturnValue({ ok: true, status: "replaced" });
    const { iframe, challenge, send, flush } = mount({ onDraft });
    const push = (extra?: Record<string, unknown>) =>
      send({ leaf: "draft", key: challenge.key, cap: "cap-d", id: "tap", text: "x", ...extra });
    const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
    try {
      push();
      expect(onDraft).not.toHaveBeenCalled();
      // Active outer userActivation without iframe focus MUST NOT authorize draft injection.
      vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true } });
      push();
      expect(onDraft).not.toHaveBeenCalled();
      document.body.dispatchEvent(new Event("touchstart", { bubbles: true }));
      clock.mockReturnValue(10_100);
      push({ gestureAt: 10_050 });
      expect(onDraft).not.toHaveBeenCalled();
      clock.mockReturnValue(20_000);
      push({ gestureAt: 19_950 });
      expect(onDraft).not.toHaveBeenCalled();
      // Genuine iframe focus + inactive userActivation still rejects.
      act(() => iframe.focus());
      vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: false } });
      push();
      expect(onDraft).not.toHaveBeenCalled();
      // Genuine iframe focus + active userActivation succeeds.
      vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true } });
      push();
      expect(onDraft).toHaveBeenCalledTimes(1);
      // Focused iframe in legacy/jsdom without userActivation API also succeeds.
      vi.stubGlobal("navigator", { ...navigator, userActivation: undefined });
      push();
      expect(onDraft).toHaveBeenCalledTimes(2);
      await flush();
    } finally { clock.mockRestore(); }
  });

  it("routes copyText through verifyFrameMessage, requiring ready state, valid challenge/cap, and focused activation", async () => {
    const onTamper = vi.fn();
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", {
      ...navigator,
      userActivation: { isActive: true, hasBeenActive: true },
      clipboard: { writeText },
    });
    const { iframe, challenge, spy, send, flush } = mount({ onTamper });

    // 1. Pre-ready copyText is ignored even when focused.
    act(() => iframe.focus());
    send({ leaf: "copyText", key: challenge.key, cap: "cap-d", id: "cp-early", text: "before ready" });
    await flush();
    expect(writeText).not.toHaveBeenCalled();

    // 2. Ready handshake enables copyText, but unfocused iframe (with forged gestureAt) is rejected.
    send({ leaf: "ready", key: challenge.key, cap: "cap-d" });
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    act(() => outside.focus());
    send({ leaf: "copyText", key: challenge.key, cap: "cap-d", id: "cp-unfocused", text: "steal", gestureAt: Date.now() });
    await flush();
    expect(writeText).not.toHaveBeenCalled();
    expect(spy).toHaveBeenLastCalledWith(
      expect.objectContaining({ leaf: "copyResult", id: "cp-unfocused", ok: false }),
      "*",
    );
    outside.remove();

    // 3. Focused iframe + ready + active userActivation copies successfully.
    act(() => iframe.focus());
    send({ leaf: "copyText", key: challenge.key, cap: "cap-d", id: "cp-ok", text: "copied value" });
    await flush();
    expect(writeText).toHaveBeenCalledWith("copied value");
    expect(spy).toHaveBeenLastCalledWith(
      expect.objectContaining({ leaf: "copyResult", id: "cp-ok", ok: true }),
      "*",
    );

    // 4. Oversized copyText fails validation cleanly with copyResult { ok: false } without tampering.
    send({ leaf: "copyText", key: challenge.key, cap: "cap-d", id: "cp-big", text: "x".repeat(1_048_577) });
    await flush();
    expect(onTamper).not.toHaveBeenCalled();
    expect(spy).toHaveBeenLastCalledWith(
      expect.objectContaining({ leaf: "copyResult", id: "cp-big", ok: false }),
      "*",
    );

    // 5. Forged key on copyText triggers tamper lockdown via verifyFrameMessage.
    send({ leaf: "copyText", key: "wrong-key", cap: "cap-d", id: "cp-tamper", text: "evil" });
    await flush();
    expect(onTamper).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it("keeps the bridge alive across capability / issueId prop updates and remounts a clean iframe on src change", async () => {
    const onDraft = vi.fn().mockReturnValue({ ok: true, status: "replaced" });
    const first = mount({ onDraft, issueId: "I1" });
    act(() => {
      root.render(<FrameHost title="HTML 预览" srcDoc="<p>payload</p>" capability="cap-d" fillHeight onDraft={onDraft} issueId="I2" />);
    });
    expect(container.querySelector("iframe")).toBe(first.iframe);
    first.grantGesture();
    first.send({ leaf: "draft", key: first.challenge.key, cap: "cap-d", id: "after-prop", text: "x" });
    await first.flush();
    expect(onDraft).toHaveBeenCalledWith(expect.objectContaining({ draftId: "after-prop", issueId: "I2" }));

    act(() => {
      root.render(<FrameHost title="HTML 预览" srcDoc="<p>other tab</p>" capability="cap-d" fillHeight onDraft={onDraft} />);
    });
    expect(container.querySelector("iframe")).not.toBe(first.iframe);
  });

  it("settles authenticated-but-malformed draft requests with a rejection instead of leaking the Promise", async () => {
    const onDraft = vi.fn();
    const { spy, challenge, send, flush } = mount({ onDraft });
    send({ leaf: "draft", key: challenge.key, cap: "cap-d", id: "blank", text: "   " });
    expect(spy).toHaveBeenLastCalledWith(
      { leaf: "draftResult", piplus: "draftResult", key: challenge.key, id: "blank", ok: false, status: "rejected", error: "empty_text" },
      "*",
    );
    send({ leaf: "draft", key: challenge.key, cap: "cap-d", id: "huge", text: "x".repeat(20_001) });
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ leaf: "draftResult", id: "huge", ok: false, error: "too_long" }), "*");
    send({ leaf: "draft", key: challenge.key, cap: "cap-d", id: "mode", text: "x", mode: "overwrite_all" });
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ leaf: "draftResult", id: "mode", ok: false, error: "invalid_payload" }), "*");
    const calls = spy.mock.calls.length;
    send({ leaf: "draft", key: challenge.key, cap: "cap-d", id: "", text: "x" });
    expect(spy.mock.calls.length).toBe(calls);
    await flush();
    expect(onDraft).not.toHaveBeenCalled();
    expect(container.querySelector("iframe")).not.toBeNull();
  });

  it("circuit-breaks forged draft keys", async () => {
    const onDraft = vi.fn();
    const onTamper = vi.fn();
    const { challenge, send } = mount({ onDraft, onTamper });
    expect(challenge.key).toBeTypeOf("string");
    expect(container.querySelector("iframe")).not.toBeNull();

    send({ leaf: "draft", key: "forged", cap: "cap-d", id: "f", text: "x" });
    expect(onDraft).not.toHaveBeenCalled();
    expect(container.querySelector("[data-frame-stopped]")).not.toBeNull();
    expect(onTamper).toHaveBeenCalledTimes(1);
  });
});
