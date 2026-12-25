// The invite page: signing up, accepting with an existing account, and telling a dead link
// from a problem that will pass.
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InviteInfoResponse, UserDTO } from "../../shared/api";
import { ApiError, api } from "../lib/api";
import { AuthProvider } from "../lib/auth";
import { click, render, setInputValue, wait } from "../test/dom";
import { InvitePage } from "./InvitePage";

const ME: UserDTO = { id: "u-me", email: "me@test.local", name: "Me", isAdmin: false };
const SHOW: InviteInfoResponse = { email: ME.email, showName: "Hamlet", role: "editor" };

function Login() {
  return <p>login {useLocation().search}</p>;
}

async function mount(user: UserDTO | null, invite: InviteInfoResponse | Error) {
  vi.spyOn(api, "me").mockResolvedValue({ user });
  const get = vi.spyOn(api, "getInvite");
  if (invite instanceof Error) get.mockRejectedValue(invite);
  else get.mockResolvedValue(invite);
  const { container } = render(
    <AuthProvider>
      <MemoryRouter initialEntries={["/invite/tok"]}>
        <Routes>
          <Route path="/invite/:token" element={<InvitePage />} />
          <Route path="/login" element={<Login />} />
          <Route path="/" element={<p>shows</p>} />
        </Routes>
      </MemoryRouter>
    </AuthProvider>,
  );
  await wait();
  return { container, get };
}

const button = (root: ParentNode, text: string) =>
  [...root.querySelectorAll("button")].find((b) => b.textContent === text) as HTMLButtonElement;

afterEach(() => vi.restoreAllMocks());

describe("invite page", () => {
  it("only a 404 is a dead link; anything else says what happened and can be retried", async () => {
    const dead = await mount(null, new ApiError(404, "nope"));
    expect(dead.container.textContent).toContain("invalid or has already been used");

    const limited = await mount(null, new ApiError(429, "Too many attempts. Try again soon."));
    expect(limited.container.textContent).toContain("Too many attempts");
    expect(limited.container.textContent).not.toContain("invalid");
    limited.get.mockResolvedValue(SHOW);
    click(button(limited.container, "Try again"));
    await wait();
    expect(limited.container.querySelector('input[name="password"]')).not.toBeNull();

    const offline = await mount(null, new TypeError("Failed to fetch"));
    expect(offline.container.textContent).toContain("Couldn't reach the server");
  });

  it("an email with an account signs in first, then joins with a click", async () => {
    const out = await mount(null, { ...SHOW, hasAccount: true });
    expect(out.container.querySelector("form")).toBeNull();
    const link = out.container.querySelector("a");
    expect(link?.getAttribute("href")).toBe("/login?next=/invite/tok");

    const { container } = await mount(ME, { ...SHOW, hasAccount: true });
    const accept = vi.spyOn(api, "acceptInvite").mockResolvedValue({ user: ME });
    expect(container.textContent).toContain("Hamlet");
    click(button(container, "Join"));
    await wait();
    expect(accept).toHaveBeenCalledWith("tok", undefined);
    expect(container.textContent).toBe("shows");
  });

  it("signed in as someone else: no Join, only switching accounts", async () => {
    const other = { ...ME, id: "u-2", email: "other@test.local" };
    const { container } = await mount(other, { ...SHOW, hasAccount: true });
    expect(button(container, "Join")).toBeUndefined();
    expect(container.textContent).toContain("signed in as other@test.local");
    vi.spyOn(api, "logout").mockResolvedValue({ ok: true });
    click(button(container, `Sign out and use ${ME.email}`));
    await wait();
    expect(container.textContent).toContain("login ?next=/invite/tok");
  });

  it("an account made meanwhile (409) turns the form into the sign-in step", async () => {
    const { container, get } = await mount(null, SHOW);
    vi.spyOn(api, "acceptInvite").mockRejectedValue(new ApiError(409, "Sign in to accept."));
    get.mockResolvedValue({ ...SHOW, hasAccount: true });
    const field = (name: string) =>
      container.querySelector(`input[name="${name}"]`) as HTMLInputElement;
    setInputValue(field("name"), "Me");
    setInputValue(field("password"), "long-enough-pw");
    act(() => {
      container
        .querySelector("form")
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await wait();
    expect(container.querySelector("form")).toBeNull();
    expect(container.textContent).toContain("Sign in to accept this invite");
  });
});
