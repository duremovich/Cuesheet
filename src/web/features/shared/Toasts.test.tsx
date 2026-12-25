import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, click, render } from "../../test/dom";
import { type ToastOptions, Toasts, useToasts } from "./Toasts";

afterEach(cleanup);

let toast: ReturnType<typeof useToasts>["toast"];
function Host() {
  const t = useToasts();
  toast = t.toast;
  return <Toasts items={t.items} dismiss={t.dismiss} />;
}
const show = (message: string, opts?: ToastOptions) => act(() => toast(message, "info", opts));
const shown = () => [...document.querySelectorAll("[data-testid='toast']")];

describe("toasts with the same message", () => {
  it("each delete keeps its own Undo", () => {
    render(<Host />);
    const first = vi.fn();
    const second = vi.fn();
    show("Deleted 1 cue.", { action: { label: "Undo", run: first } });
    show("Deleted 1 cue.", { action: { label: "Undo", run: second } });
    expect(shown()).toHaveLength(2);
    click(shown()[0]?.querySelector("button") as Element);
    expect(first).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    expect(shown()).toHaveLength(1);
  });

  it("a plain one, or one that says so, replaces the last", () => {
    render(<Host />);
    show("Couldn't save");
    show("Couldn't save");
    expect(shown()).toHaveLength(1);
    const actions = [{ label: "Clear filters", run: () => undefined }];
    show("Hidden", { actions, replace: true });
    show("Hidden", { actions, replace: true });
    expect(shown()).toHaveLength(2);
  });
});
