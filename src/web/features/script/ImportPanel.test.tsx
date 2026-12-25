import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { MAX_ATTACHMENT_BYTES } from "../../../shared/attachments";
import { render, wait } from "../../test/dom";
import { extractScript, type ScriptText } from "./contract";
import { ImportPanel, originalTooBig, textTooBig } from "./ImportPanel";
import type { ScriptSource } from "./source";
import { SAMPLE } from "./testData";

vi.mock("./contract", async (original) => ({
  ...(await original<typeof import("./contract")>()),
  extractScript: vi.fn(),
}));

describe("import size checks (before any upload)", () => {
  it("refuses extracted text over the route's 8 MB limit", () => {
    expect(textTooBig(SAMPLE)).toBeNull();
    const big = {
      ...SAMPLE,
      blocks: Array.from({ length: 900 }, (_, i) => ({
        i,
        page: 1,
        kind: "other" as const,
        text: "x".repeat(10_000),
      })),
    };
    expect(textTooBig(big)).toMatch(/over 8 MB/);
  });
  it("flags an original over the attachment limit (the text still imports)", () => {
    expect(originalTooBig(new Blob(["abc"]))).toBe(false);
    expect(originalTooBig({ size: MAX_ATTACHMENT_BYTES + 1 } as Blob)).toBe(true);
  });
});

describe("two files dropped in a row", () => {
  it("previews the last one, whichever is read first", async () => {
    const done = new Map<string, (t: ScriptText) => void>();
    vi.mocked(extractScript).mockImplementation(
      (file) => new Promise((resolve) => done.set((file as File).name, resolve)),
    );
    const { container } = render(
      <ImportPanel
        source={{} as ScriptSource}
        showId="s"
        defaultLabel="v1"
        isNewVersion={false}
        onDone={() => {}}
      />,
    );
    const drop = (name: string) => {
      const e = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(e, "dataTransfer", { value: { files: [new File(["x"], name)] } });
      const zone = container.querySelector('[data-testid="script-import"] > div') as HTMLElement;
      act(() => {
        zone.dispatchEvent(e);
      });
    };
    drop("old.pdf");
    drop("new.pdf");
    done.get("new.pdf")?.(SAMPLE);
    await wait(0);
    done.get("old.pdf")?.(SAMPLE);
    await wait(0);
    const preview = container.querySelector('[data-testid="import-preview"]');
    expect(preview?.textContent).toContain("new.pdf");
    expect(preview?.textContent).not.toContain("old.pdf");
  });
});
