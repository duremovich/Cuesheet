import { act } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { api, UnauthorizedError } from "../lib/api";
import { AuthProvider } from "../lib/auth";
import { cleanup, render } from "../test/dom";
import { AppHeader } from "./AppHeader";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function signOut(failure: Error) {
  vi.spyOn(api, "me").mockResolvedValue({
    user: { id: "u", email: "u@test.local", name: "Dylan", isAdmin: false },
  });
  vi.spyOn(api, "logout").mockRejectedValue(failure);
  const { container } = render(
    <MemoryRouter>
      <AuthProvider>
        <AppHeader />
      </AuthProvider>
    </MemoryRouter>,
  );
  await act(async () => {});
  const button = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === "Sign out",
  );
  await act(async () => button?.click());
  return container;
}

it("a sign-out that didn't reach the server says so and stays signed in", async () => {
  const c = await signOut(new Error("offline"));
  expect(c.querySelector('[role="alert"]')?.textContent).toMatch(/still signed in/);
  expect(c.querySelector('[data-testid="current-user"]')?.textContent).toBe("Dylan");
});

it("a session that had already ended counts as signed out", async () => {
  const c = await signOut(new UnauthorizedError("Not signed in"));
  expect(c.querySelector('[data-testid="current-user"]')).toBeNull();
});
