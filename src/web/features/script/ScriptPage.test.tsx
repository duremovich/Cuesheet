// The Script tab around an import: "Add pages" stays on its version until its own import is
// done, and an original that didn't upload can be sent again without picking it again.
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AttachmentRow } from "../../../shared/tables";
import { emptyData } from "../../lib/show-state";
import type { ShowState, ShowStore } from "../../lib/show-store";
import { click, render, wait } from "../../test/dom";
import { type Workspace, WorkspaceContext } from "../show/workspace";
import type { ImportVersionResponse, ScriptVersionRow } from "./contract";
import { uploadOriginal } from "./ImportPanel";
import { ScriptPage } from "./ScriptPage";
import { type ScriptSource, ScriptSourceProvider } from "./source";
import { SAMPLE } from "./testData";

const h = vi.hoisted(() => ({ state: null as unknown, listeners: new Set<() => void>() }));
const store = {
  getState: () => h.state as ShowState,
  subscribe: (l: () => void) => {
    h.listeners.add(l);
    return () => h.listeners.delete(l);
  },
} as unknown as ShowStore;

vi.mock("../../lib/show-store", async (original) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (l: () => void) => {
    h.listeners.add(l);
    return () => h.listeners.delete(l);
  };
  return {
    ...(await original<typeof import("../../lib/show-store")>()),
    useShowStoreInstance: () => store,
    useShowStore: (select: (s: unknown) => unknown) =>
      useSyncExternalStore(subscribe, () => select(h.state)),
  };
});
vi.mock("./ImportPanel", async (original) => ({
  ...(await original<typeof import("./ImportPanel")>()),
  uploadOriginal: vi.fn(),
}));
vi.mock("./addPages/read", () => ({
  readIncoming: async (f: File, file: number) => ({
    name: f.name,
    bytes: new Uint8Array(),
    pages: [{ key: `${file}:0`, file, index: 0, fileName: f.name, label: "13", firstLine: "" }],
  }),
}));
vi.mock("./addPages/merge", async (original) => ({
  ...(await original<typeof import("./addPages/merge")>()),
  mergePdf: async () => new Uint8Array([1]),
}));
vi.mock("./extract/pdf", async (original) => ({
  ...(await original<typeof import("./extract/pdf")>()),
  extractPdf: async () => SAMPLE,
}));
vi.mock("./pdf/pdfjs", () => ({ loadPdfjs: async () => ({}) }));

const common = {
  custom: {},
  created_at: 0,
  created_by: "",
  updated_at: 0,
  updated_by: "",
};
const version = (id: string, position: number, attachment_id: string | null) =>
  ({
    ...common,
    id,
    script_id: "sc",
    label: id,
    attachment_id,
    source: "pdf",
    confidence: 1,
    position,
    page_map: [],
    stats: {},
  }) as unknown as ScriptVersionRow;

/** The show with these versions, the last one current. */
function setVersions(...versions: ScriptVersionRow[]) {
  const data = emptyData();
  data.tables.scripts = new Map([
    ["sc", { ...common, id: "sc", title: "S", current_version_id: versions.at(-1)?.id ?? null }],
  ]) as typeof data.tables.scripts;
  data.tables.script_versions = new Map(
    versions.map((v) => [v.id, v]),
  ) as typeof data.tables.script_versions;
  data.tables.attachments = new Map([
    ["a1", { ...common, id: "a1", filename: "script.pdf", content_type: "application/pdf" }],
  ]) as unknown as Map<string, AttachmentRow>;
  h.state = { ...data, status: "ready", error: null, role: null, show: null };
  snap = {
    scripts: data.tables.scripts,
    versions: data.tables.script_versions,
    anchors: new Map(),
  };
  for (const l of [...h.listeners]) l();
}
let snap: ReturnType<ScriptSource["getSnapshot"]>;

const v1 = version("v1", 1, "a1");
const btn = (root: ParentNode, name: string) =>
  [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === name) as HTMLElement;
const q = (root: ParentNode, id: string) =>
  root.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function openPreview() {
  setVersions(v1);
  const toast = vi.fn();
  const source: ScriptSource = {
    subscribe: store.subscribe,
    getSnapshot: () => snap,
    apply: vi.fn(async () => undefined),
    importVersion: vi.fn(async (req): Promise<ImportVersionResponse> => {
      // The new version is current as soon as the server has it.
      setVersions(v1, version(req.versionId, 2, null));
      return { versionId: req.versionId, results: [] } as unknown as ImportVersionResponse;
    }),
    setOriginal: vi.fn(async () => undefined),
    fetchText: vi.fn(async () => SAMPLE),
  };
  const ws = {
    showId: "s",
    showName: "Show",
    role: "editor",
    userId: "u",
    canEdit: true,
    canComment: true,
    memberNames: new Map(),
    toast,
    reportError: vi.fn(),
  } as unknown as Workspace;
  const { container } = render(
    <MemoryRouter initialEntries={["/shows/s/script"]}>
      <WorkspaceContext.Provider value={ws}>
        <ScriptSourceProvider store={store} showId="s" source={source}>
          <ScriptPage />
        </ScriptSourceProvider>
      </WorkspaceContext.Provider>
    </MemoryRouter>,
  );
  await wait(0);
  click(btn(container, "Add pages…"));
  await vi.waitFor(async () => {
    await wait(0);
    expect(q(container, "add-pages-input")).not.toBeNull();
  });
  const input = q(container, "add-pages-input") as HTMLInputElement;
  Object.defineProperty(input, "files", { value: [new File(["x"], "p13.pdf")] });
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await wait(0);
  click(q(container, "add-pages-preview-button") as HTMLElement);
  await wait(20);
  expect(q(container, "add-pages-preview")).not.toBeNull();
  return { container, toast };
}

beforeEach(() => {
  localStorage.setItem("cuesheet.scriptView.u.s", JSON.stringify("text"));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(new Uint8Array([1]))),
  );
  vi.mocked(uploadOriginal).mockReset();
  return () => vi.unstubAllGlobals();
});

describe("ScriptPage: Add pages", () => {
  it("stays on its import while the merged PDF uploads, then offers a retry with that file", async () => {
    const { container, toast } = await openPreview();
    let fail = (_: string) => {};
    vi.mocked(uploadOriginal).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          fail = resolve;
        }),
    );
    click(btn(container, "Import"));
    await wait(0);
    // The new version is current, and the panel still shows what it's doing.
    expect(container.querySelector("select")?.textContent).toContain("(current)");
    expect(q(container, "add-pages-preview")?.textContent).toContain("Uploading the merged PDF…");

    fail("network error");
    await wait(0);
    expect(q(container, "add-pages")).toBeNull();
    const banner = q(container, "original-missing") as HTMLElement;
    expect(banner.textContent).toContain("network error");

    const [, , versionId, file] = vi.mocked(uploadOriginal).mock.calls[0] ?? [];
    vi.mocked(uploadOriginal).mockResolvedValueOnce(null);
    click(btn(banner, "Retry"));
    await wait(0);
    expect(vi.mocked(uploadOriginal).mock.calls[1]?.slice(1)).toEqual(["s", versionId, file]);
    expect(file?.name).toMatch(/^script \(.*\)\.pdf$/);
    expect(q(container, "original-missing")).toBeNull();
    expect(toast).toHaveBeenCalledWith("Original file attached.");
  });

  it("starts over when somebody else imports a version meanwhile", async () => {
    const { container } = await openPreview();
    const { act } = await import("react");
    act(() => setVersions(v1, version("v2", 2, "a1")));
    await wait(0);
    expect(q(container, "add-pages-preview")).toBeNull();
    expect(q(container, "add-pages")?.textContent).toContain("Add pages to v2");
  });
});
