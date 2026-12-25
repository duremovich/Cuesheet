import { describe, expect, it, vi } from "vitest";
import { render } from "../../test/dom";
import { anchorRow, cueRow, SAMPLE } from "../script/testData";
import PdfCallingScript from "./PdfCallingScript";

// A PDF whose pages hold none of the script's lines (its glyph map finds no block).
vi.mock("../script/pdf/pdfDocument", async (original) => {
  const page = { page: 1, width: 612, height: 792, geom: { items: [] } };
  const pdf = { pages: [page], doc: { getPage: () => new Promise(() => {}) } };
  return {
    ...(await original<typeof import("../script/pdf/pdfDocument")>()),
    usePdf: () => ({ pdf, error: null }),
    glyphMapOf: () => [],
  };
});

describe("PdfCallingScript", () => {
  const cues = new Map([
    ["c1", cueRow({ id: "c1", number: "14.20", trigger_type: "LX", trigger_value: "117" })],
  ]);
  const show = (anchors: ReturnType<typeof anchorRow>[]) =>
    render(
      <PdfCallingScript
        pdfUrl="/x.pdf"
        text={SAMPLE}
        anchors={anchors}
        cues={cues}
        fieldOptions={{} as never}
        labelOf={(p) => String(p + 11)}
      />,
    ).container;

  it("lists the cues it can't mark on a page instead of leaving them out", () => {
    const c = show([anchorRow({ id: "a1", cue_id: "c1", block: 7 })]);
    const list = c.querySelector('[data-testid="print-pdf-unlocated"]');
    expect(list?.textContent).toContain("Not on a page");
    expect(list?.querySelector("li")?.textContent).toMatch(/^Q 14\.20 · page 13 · LX 117/);
    // It follows the last page, so that one breaks too.
    expect(c.querySelector('[data-testid="print-pdf-page"]')?.hasAttribute("data-last")).toBe(
      false,
    );
  });

  it("no list when every cue is on a page", () => {
    const c = show([]);
    expect(c.querySelector('[data-testid="print-pdf-unlocated"]')).toBeNull();
  });
});
