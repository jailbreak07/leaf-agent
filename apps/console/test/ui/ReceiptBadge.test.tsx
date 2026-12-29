// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ReceiptBadge } from "@/ui/feedback/ReceiptBadge.tsx";

describe("ReceiptBadge", () => {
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

  it("renders nothing when receipt is absent", () => {
    act(() => {
      root.render(<ReceiptBadge receipt={null} />);
    });
    expect(container.innerHTML).toBe("");
  });

  it("renders compact pill variant", () => {
    act(() => {
      root.render(
        <ReceiptBadge
          variant="pill"
          receipt={{ deliveredAt: 1733455380000, readerName: "凭据与接入" }}
        />,
      );
    });

    const pill = container.querySelector("[data-receipt-pill]");
    expect(pill).not.toBeNull();
    expect(pill?.textContent).toBe("已回复");
  });

  it("renders inline chat receipt progression (delivered -> woken -> read, read time only in tooltip)", () => {
    const readDate = new Date(2026, 11, 11, 0, 21, 0);
    const today = readDate.getTime();
    act(() => {
      root.render(
        <ReceiptBadge
          variant="inline"
          today={today}
          receipt={{ deliveredAt: readDate.getTime() - 10_000, readerName: "Master" }}
        />,
      );
    });
    let el = container.querySelector("[data-receipt-inline]");
    expect(el?.textContent).toBe("已送达");
    expect(el?.getAttribute("data-receipt-stage")).toBe("delivered");

    act(() => {
      root.render(
        <ReceiptBadge
          variant="inline"
          today={today}
          receipt={{ deliveredAt: readDate.getTime() - 10_000, wokenAt: readDate.getTime() - 5_000, readerName: "Master" }}
        />,
      );
    });
    el = container.querySelector("[data-receipt-inline]");
    expect(el?.textContent).toBe("已接收");
    expect(el?.getAttribute("data-receipt-stage")).toBe("woken");
    expect(el?.getAttribute("title")).not.toContain("叫醒");

    act(() => {
      root.render(
        <ReceiptBadge
          variant="inline"
          today={today}
          receipt={{
            deliveredAt: readDate.getTime() - 10_000,
            wokenAt: readDate.getTime() - 5_000,
            readAt: readDate.getTime(),
            readerName: "Master",
          }}
        />,
      );
    });
    el = container.querySelector("[data-receipt-inline]");
    expect(el?.textContent).toBe("已读");
    expect(el?.textContent).not.toMatch(/\d{2}:\d{2}/);
    expect(el?.getAttribute("title")).toBe("已读于 00:21");
    expect(el?.getAttribute("data-receipt-stage")).toBe("read");
  });
});
