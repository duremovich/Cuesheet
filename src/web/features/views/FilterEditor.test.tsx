import { useState } from "react";
import { expect, it } from "vitest";
import type { Filter } from "../../../shared/views";
import { render, setInputValue } from "../../test/dom";
import { FilterEditor } from "./FilterEditor";

it("a number filter keeps what you type: 1.05", () => {
  const seen: unknown[] = [];
  function Harness() {
    const [filter, setFilter] = useState<Filter>({ key: "qty", op: "gt" });
    return (
      <FilterEditor<{ qty: number }>
        filter={filter}
        fields={[{ key: "qty", title: "Qty", type: "number", getValue: (r) => r.qty }]}
        rows={[]}
        label="Filter 1"
        onChange={(f) => {
          seen.push(f.value);
          setFilter(f);
        }}
        onRemove={() => {}}
      />
    );
  }
  render(<Harness />);
  const input = document.querySelector('[aria-label="Filter 1 value"]') as HTMLInputElement;
  for (const text of ["1", "1.0", "1.05"]) {
    setInputValue(input, text);
    expect(input.value).toBe(text);
  }
  expect(seen).toEqual([1, 1, 1.05]);
});
