// Text drafts next to other people's edits, Escape and slow saves: note cards, the compose
// box, a version's fields, a file's caption.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newId } from "../../../shared/ids";
import { ApiError, api } from "../../lib/api";
import { useShowStore } from "../../lib/show-store";
import { cleanup, click, press, setInputValue, wait } from "../../test/dom";
import { fakeShow } from "../../test/show";
import { AttachmentsField } from "../attachments/Attachments";
import { uploadQueue } from "../attachments/state";
import { ContentVersions } from "../content/ContentVersions";
import { NoteCompose, type NoteComposeHandle } from "./NoteCompose";
import { NoteList } from "./NoteList";

let show: ReturnType<typeof fakeShow>;
beforeEach(() => {
  localStorage.clear();
  show = fakeShow();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const byLabel = <T extends HTMLElement>(label: string) =>
  document.querySelector(`[aria-label="${label}"]`) as T;

function AllNotes() {
  const notes = useShowStore((s) => s.tables.notes);
  return <NoteList notes={[...notes.values()]} />;
}

describe("a note card's editor", () => {
  const id = newId();
  const body = () => show.data.tables.notes.get(id)?.body;
  const open = async () => {
    show.apply([{ op: "create", table: "notes", id, fields: { body: "old", status: "Open" } }]);
    await show.open(<AllNotes />);
    click(byLabel("Edit note"));
    const el = document.querySelector("[data-testid='note'] textarea") as HTMLTextAreaElement;
    act(() => el.focus());
    return el;
  };

  it("left untouched doesn't write its old text over someone else's change", async () => {
    const el = await open();
    await show.remote([{ op: "update", table: "notes", id, fields: { body: "theirs" } }]);
    act(() => el.blur());
    await wait();
    expect(show.sent).toEqual([]);
    expect(body()).toBe("theirs");
  });

  it("saves what you typed", async () => {
    const el = await open();
    setInputValue(el, "mine");
    act(() => el.blur());
    await wait();
    expect(body()).toBe("mine");
  });
});

describe("a version's text fields", () => {
  const content = newId();
  const version = newId();
  const open = async () => {
    show.apply([
      { op: "create", table: "content", id: content, fields: { name: "VAMP" } },
      {
        op: "create",
        table: "content_versions",
        id: version,
        fields: { content_id: content, version: "V01", file_path: "/a" },
      },
    ]);
    await show.open(
      <div data-testid="row-panel" tabIndex={-1}>
        <ContentVersions contentId={content} />
      </div>,
    );
    const el = byLabel<HTMLInputElement>("File path");
    act(() => el.focus());
    return el;
  };

  it("Escape reverts", async () => {
    const el = await open();
    setInputValue(el, "/typo");
    press("Escape", {}, el);
    await wait();
    expect(show.sent).toEqual([]);
    expect(el.value).toBe("/a");
  });

  it("Enter saves once", async () => {
    const el = await open();
    setInputValue(el, "/b");
    press("Enter", {}, el);
    await wait();
    expect(show.sent).toHaveLength(1);
    expect(show.data.tables.content_versions.get(version)?.file_path).toBe("/b");
  });

  it("left untouched doesn't write over someone else's change", async () => {
    const el = await open();
    await show.remote([
      { op: "update", table: "content_versions", id: version, fields: { file_path: "/theirs" } },
    ]);
    act(() => el.blur());
    await wait();
    expect(show.sent).toEqual([]);
  });
});

it("a caption left untouched doesn't write over someone else's change", async () => {
  const content = newId();
  const file = newId();
  show.apply([
    { op: "create", table: "content", id: content, fields: { name: "VAMP" } },
    {
      op: "create",
      table: "attachments",
      id: file,
      fields: {
        table: "content",
        record_id: content,
        field: "attachments",
        filename: "a.png",
        content_type: "image/png",
        size: 1,
        custom: { caption: "old" },
      },
    },
  ]);
  await show.open(<AttachmentsField table="content" recordId={content} />);
  const el = byLabel<HTMLInputElement>("Caption for a.png");
  act(() => el.focus());
  await show.remote([
    { op: "update", table: "attachments", id: file, fields: { custom: { caption: "theirs" } } },
  ]);
  act(() => el.blur());
  await wait();
  expect(show.sent).toEqual([]);
  expect(el.value).toBe("theirs");
});

describe("the compose box while a note is saving", () => {
  const box = () => document.querySelector("textarea") as HTMLTextAreaElement;
  const photo = (name: string) => new File(["x"], name, { type: "image/png" });
  const pendingFiles = () =>
    [...document.querySelectorAll("[data-testid='pending-file']")].map((e) => e.textContent);

  it("keeps the text, photos and priority added meanwhile for the next note", async () => {
    const add = vi.spyOn(uploadQueue, "add").mockReturnValue([]);
    const handle: { current: NoteComposeHandle | null } = { current: null };
    await show.open(<NoteCompose ref={handle} subject={null} />);
    let release = () => {};
    show.gate = new Promise<void>((r) => {
      release = r;
    });
    act(() => handle.current?.addFiles([photo("one.png")]));
    setInputValue(box(), "first");
    press("Enter", {}, box());
    await wait();
    act(() => handle.current?.addFiles([photo("two.png")]));
    setInputValue(box(), "first second");
    act(() => {
      box().dispatchEvent(
        new KeyboardEvent("keydown", { code: "Digit2", key: "2", altKey: true, bubbles: true }),
      );
    });
    release();
    await wait(5);

    expect(add.mock.calls.map((c) => c[2].map((f) => f.name))).toEqual([["one.png"]]);
    expect(box().value).toBe("second");
    expect(pendingFiles()).toHaveLength(1);
    expect(pendingFiles()[0]).toContain("two.png");
    expect(byLabel<HTMLSelectElement>("Priority").value).toBe("2");

    press("Enter", {}, box());
    await wait(5);
    expect([...show.data.tables.notes.values()].map((n) => n.body)).toEqual(["first", "second"]);
    expect(box().value).toBe("");
    expect(pendingFiles()).toEqual([]);
    expect(byLabel<HTMLSelectElement>("Priority").value).toBe("");
  });

  it("a note sent again after its answer got lost is saved once", async () => {
    const saved = vi.fn();
    await show.open(<NoteCompose subject={null} onSaved={saved} />);
    // The server takes the note, but the answer never comes back.
    vi.spyOn(api, "mutate").mockImplementationOnce(async (_id, req) => {
      show.apply(req.ops);
      throw new TypeError("Failed to fetch");
    });
    setInputValue(box(), "first");
    press("Enter", {}, box());
    await wait(5);
    expect(box().value).toBe("first");
    expect(saved).not.toHaveBeenCalled();

    // The server refuses the id it has.
    const id = [...show.data.tables.notes.keys()][0] as string;
    vi.mocked(api.mutate).mockImplementationOnce(async (_id, req) => {
      expect(req.ops[0]).toMatchObject({ op: "create", id });
      throw new ApiError(400, `notes ${id} already exists`, 0);
    });
    press("Enter", {}, box());
    await wait(5);
    expect(saved).toHaveBeenCalledWith(expect.objectContaining({ id }));
    expect(box().value).toBe("");
    expect(show.data.tables.notes.size).toBe(1);

    // The same text again is a new note.
    setInputValue(box(), "first");
    press("Enter", {}, box());
    await wait(5);
    expect(show.data.tables.notes.size).toBe(2);
  });

  it("a failed note that arrived over the socket meanwhile isn't sent again; an edited one is new", async () => {
    await show.open(<NoteCompose subject={null} />);
    const lose = () =>
      vi.mocked(api.mutate).mockImplementationOnce(async (_id, req) => {
        show.apply(req.ops);
        throw new TypeError("Failed to fetch");
      });
    lose();
    setInputValue(box(), "first");
    press("Enter", {}, box());
    await wait(5);
    await show.remote([]);
    press("Enter", {}, box());
    await wait(5);
    expect(box().value).toBe("");
    expect(show.sent).toEqual([]);

    show.fail = new Error("offline");
    setInputValue(box(), "second");
    press("Enter", {}, box());
    await wait(5);
    show.fail = null;
    setInputValue(box(), "second, longer");
    press("Enter", {}, box());
    await wait(5);
    const ids = show.sent.map((ops) => (ops[0] as { id: string }).id);
    expect(new Set(ids).size).toBe(2);
  });

  it("keeps everything when the save fails", async () => {
    await show.open(<NoteCompose subject={null} />);
    show.fail = new Error("offline");
    setInputValue(box(), "first");
    press("Enter", {}, box());
    await wait(5);
    expect(box().value).toBe("first");
  });
});
