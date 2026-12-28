// @vitest-environment happy-dom
import { cleanup, click, find, mount } from "./support/dom";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

// The page takes its language from the document once, when its modules load.
vi.hoisted(() => { document.documentElement.lang = "vi"; });
const { Faceted, FacetedContent, FacetedItem, FacetedList, FacetedTrigger } = await import("../src/components/ui/faceted");

afterEach(cleanup);

describe("a pick-list filter in Vietnamese", () => {
  it("announces what was chosen and unchosen in Vietnamese", async () => {
    const items = [{ value: "ok", label: "Xong" }, { value: "bad", label: "Lỗi" }];
    await mount(createElement(Faceted, { items, multiple: true },
      createElement(FacetedTrigger, { "data-key": "open" } as object, "Kết quả"),
      createElement(FacetedContent, null, createElement(FacetedList, null, items.map((i) => createElement(FacetedItem, { key: i.value, value: i.value, "data-key": i.value } as never, i.label))))));
    await click('[data-key="open"]');
    await click('[data-key="ok"]');
    expect(find('[aria-live="polite"].sr-only').textContent).toBe("Đã chọn Xong");
    await click('[data-key="ok"]');
    expect(find('[aria-live="polite"].sr-only').textContent).toBe("Đã bỏ chọn Xong");
  });
});
