import { describe, expect, it } from "vitest";
import { UrlWrites } from "./urlWrites";

describe("UrlWrites", () => {
  it("knows its own writes, also one that arrives after a later one was made", () => {
    const w = new UrlWrites("a");
    expect(w.arrived("a")).toBe(true);
    w.wrote("b");
    w.wrote("c");
    expect(w.arrived("b")).toBe(true);
    expect(w.arrived("c")).toBe(true);
    // Settled: b again is someone else's (back, a link).
    expect(w.arrived("b")).toBe(false);
  });

  it("a write that never arrived doesn't hide a later link to that row", () => {
    const w = new UrlWrites("a");
    w.wrote("b");
    w.wrote("c");
    expect(w.arrived("c")).toBe(true);
    expect(w.arrived("b")).toBe(false);
  });

  it("anything else came from elsewhere", () => {
    const w = new UrlWrites(null);
    expect(w.arrived("x")).toBe(false);
    w.wrote("b");
    expect(w.arrived("x")).toBe(false);
    // Adopted, so going back to the row we were on is a jump too.
    expect(w.current).toBe("x");
    expect(w.arrived("b")).toBe(true); // still in flight
    expect(w.arrived("x")).toBe(true);
    expect(w.arrived("b")).toBe(false);
  });
});
