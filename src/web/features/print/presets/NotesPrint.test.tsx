import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newId } from "../../../../shared/ids";
import type { CreateShareLinkRequest, ShareLinkDTO } from "../../../../shared/share";
import { api } from "../../../lib/api";
import { cleanup, click, wait } from "../../../test/dom";
import { fakeShow } from "../../../test/show";
import { NotesPrint } from "./NotesPrint";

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

it("trying again after a link couldn't be made makes only the missing ones", async () => {
  const people = ["Al", "Bo", "Cy"].map((name) => ({ id: newId(), name }));
  for (const p of people) {
    const note = newId();
    show.apply([
      { op: "create", table: "persons", id: p.id, fields: { name: p.name } },
      { op: "create", table: "notes", id: note, fields: { body: "x", status: "Open" } },
      { op: "link", table: "notes", id: note, field: "assignees", targetId: p.id },
    ]);
  }
  const live: ShareLinkDTO[] = [];
  const asked: string[] = [];
  let failFor: string | undefined = people[1]?.id;
  // The panel's own load fails: it must not take that for "nobody has a link".
  vi.spyOn(api, "shareLinks")
    .mockRejectedValueOnce(new Error("offline"))
    .mockImplementation(async () => ({ links: [...live] }));
  vi.spyOn(api, "createShareLink").mockImplementation(
    async (_show: string, req: CreateShareLinkRequest) => {
      const person = req.options?.person as string;
      if (person === failFor) throw new Error("network");
      asked.push(person);
      const link = {
        id: `link-${person}`,
        kind: "print",
        table: "notes",
        preset: "by-person",
        options: { person },
        revokedAt: null,
        expiresAt: null,
      } as unknown as ShareLinkDTO;
      live.push(link);
      return { link, path: `/s/${person}` };
    },
  );
  await show.open(<NotesPrint preset="by-person" />);
  const $ = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement;
  const shown = () => document.querySelectorAll('[data-testid="distribute-share-link"]').length;
  click($("distribute-notes"));
  await wait(5);
  click($("distribute-create-link"));
  await wait(5);
  expect(shown()).toBe(1);
  expect($("distribute-create-link").textContent).toBe("Create 2 links");

  failFor = undefined;
  click($("distribute-create-link"));
  await wait(5);
  expect(shown()).toBe(3);
  expect(asked).toEqual(people.map((p) => p.id));
});
