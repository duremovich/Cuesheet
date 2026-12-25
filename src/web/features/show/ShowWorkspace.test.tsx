// The show workspace's own state: the member list, the session ⌘K offers, Show settings,
// and the Sharing form.
import { act } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MemberDTO, Role, ShowResponse } from "../../../shared/api";
import { api } from "../../lib/api";
import { AuthProvider } from "../../lib/auth";
import { type ShowStore, ShowStoreProvider, useShowStoreInstance } from "../../lib/show-store";
import type { ShowSocketState } from "../../lib/useShowSocket";
import { cleanup, click, press, render, wait } from "../../test/dom";
import { fakeShow } from "../../test/show";
import { SharingSection } from "./ShareSettings";
import { ShowWorkspace } from "./ShowWorkspace";

let socket: ShowSocketState;
vi.mock("../../lib/useShowSocket", () => ({ useShowSocket: () => socket }));

let show: ReturnType<typeof fakeShow>;
beforeEach(() => {
  localStorage.clear();
  socket = { status: "connected", people: 1, clients: 1 };
  show = fakeShow();
  Element.prototype.scrollIntoView = () => {}; // not in jsdom
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const member = (id: string, name: string): MemberDTO => ({
  userId: id,
  name,
  email: `${id}@test.local`,
  role: "editor",
  source: "direct",
  directRole: "editor",
  teamRole: null,
  invitedBy: null,
  joinedAt: 0,
  lastActiveAt: null,
});
const $ = (selector: string) => document.querySelector(selector) as HTMLElement;

async function open(role: Role) {
  const data = {
    show: {
      showId: "s",
      name: "S",
      currentSession: "Tech 1",
      createdAt: 0,
      teamId: null,
      teamName: null,
      invitePolicy: "editors",
    },
    role,
  } as unknown as ShowResponse;
  vi.spyOn(api, "me").mockResolvedValue({
    user: { id: "u", email: "u@test.local", name: "U", isAdmin: false },
  });
  vi.spyOn(api, "getShow").mockResolvedValue(data);
  vi.spyOn(api, "showInvites").mockResolvedValue({ invites: [] });
  vi.spyOn(api, "people").mockResolvedValue({ people: [] });
  vi.spyOn(api, "listTeams").mockResolvedValue({ teams: [] });
  vi.spyOn(api, "shareLinks").mockResolvedValue({ links: [] });
  vi.spyOn(api, "storage").mockResolvedValue({ usedBytes: 0, limitBytes: 1 });
  let store: ShowStore | undefined;
  function Probe() {
    store = useShowStoreInstance();
    return null;
  }
  const ui = () => (
    <AuthProvider>
      <MemoryRouter initialEntries={["/shows/s/cues"]}>
        <ShowStoreProvider showId="s" show={{ name: "S", currentSession: "Tech 1" }}>
          <Probe />
          <ShowWorkspace data={data} />
        </ShowStoreProvider>
      </MemoryRouter>
    </AuthProvider>
  );
  const r = render(ui());
  await wait(5);
  return {
    store: store as unknown as ShowStore,
    /** The socket reports something new. */
    async say(next: Partial<ShowSocketState>) {
      socket = { ...socket, ...next };
      r.rerender(ui());
      await wait(5);
    },
  };
}

const toggleSettings = async () => {
  click($('[aria-label="Show settings"]'));
  await wait(5);
};
const listed = () => $('[data-testid="members"]')?.textContent ?? "";

it("the member list is loaded again when settings open, someone new comes online or the connection returns; a failure keeps it", async () => {
  let now = [member("u", "U"), member("a", "Al")];
  const members = vi.spyOn(api, "members").mockImplementation(async () => ({ members: now }));
  const ws = await open("editor");
  expect(members).toHaveBeenCalledTimes(1);

  now = [...now, member("b", "Bo")];
  await toggleSettings();
  expect(listed()).toContain("Bo");
  await toggleSettings();

  members.mockRejectedValueOnce(new Error("offline"));
  await toggleSettings();
  expect(listed()).toContain("Bo");

  // Someone the list doesn't have; then the same people again: nothing to load.
  now = [...now, member("c", "Cy")];
  const users = [
    { id: "a", name: "Al", readOnly: false, connections: 1 },
    { id: "c", name: "Cy", readOnly: false, connections: 1 },
    { id: "share:1", name: "Guest (read-only)", readOnly: true, connections: 1 },
  ];
  await ws.say({ users });
  expect(listed()).toContain("Cy");
  const calls = members.mock.calls.length;
  await ws.say({ users: [...users] });
  expect(members).toHaveBeenCalledTimes(calls);

  now = now.filter((m) => m.name !== "Al");
  await ws.say({ status: "disconnected", users: [] });
  await ws.say({ status: "connected" });
  expect(listed()).not.toContain("Al");
});

it("⌘K doesn't offer a session that was cleared", async () => {
  vi.spyOn(api, "members").mockResolvedValue({ members: [] });
  const ws = await open("editor");
  press("k", { mod: true });
  await wait(5);
  expect(document.body.textContent).toContain("Print notes by person (Tech 1)");
  act(() => ws.store.setShow({ name: "S", currentSession: null }));
  await wait(5);
  expect(document.body.textContent).toContain("Print notes by person");
  expect(document.body.textContent).not.toContain("(Tech 1)");
});

it("a viewer can close Show settings with Escape", async () => {
  vi.spyOn(api, "members").mockResolvedValue({ members: [member("u", "U")] });
  await open("viewer");
  await toggleSettings();
  const panel = $('[role="dialog"][aria-label="Show settings"]');
  expect(panel.contains(document.activeElement)).toBe(true);
  press("Escape");
  expect($('[role="dialog"][aria-label="Show settings"]')).toBeNull();
  expect(document.activeElement).toBe($('[aria-label="Show settings"]'));
});

it("a second click on Create link while it's being made does nothing", async () => {
  vi.spyOn(api, "me").mockResolvedValue({ user: null });
  vi.spyOn(api, "shareLinks").mockResolvedValue({ links: [] });
  let fail = (_: Error) => {};
  const create = vi.spyOn(api, "createShareLink").mockImplementation(
    () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  );
  await show.open(
    <AuthProvider>
      <SharingSection />
    </AuthProvider>,
  );
  const submit = () => $('form[aria-label="New share link"] button') as HTMLButtonElement;
  click(submit());
  click(submit());
  expect(create).toHaveBeenCalledTimes(1);
  // It failed: you can try again.
  await act(async () => fail(new Error("offline")));
  click(submit());
  expect(create).toHaveBeenCalledTimes(2);
});
