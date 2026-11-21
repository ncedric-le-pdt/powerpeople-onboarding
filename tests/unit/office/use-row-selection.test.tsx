// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useRowSelection } from "@/components/office/use-row-selection";

describe("useRowSelection", () => {
  test("starts empty and toggles single ids", () => {
    const { result } = renderHook(() => useRowSelection(["a", "b", "c"]));
    expect(result.current).toMatchObject({ count: 0, allSelected: false, someSelected: false, selectedIds: [] });
    act(() => result.current.toggle("b"));
    expect(result.current).toMatchObject({ count: 1, someSelected: true, allSelected: false, selectedIds: ["b"] });
    expect(result.current.isSelected("b")).toBe(true);
    act(() => result.current.toggle("b"));
    expect(result.current.count).toBe(0);
  });

  test("toggleAll selects the page, then clears it; clear resets", () => {
    const { result } = renderHook(() => useRowSelection(["a", "b"]));
    act(() => result.current.toggleAll());
    expect(result.current).toMatchObject({ count: 2, allSelected: true, someSelected: false, selectedIds: ["a", "b"] });
    act(() => result.current.toggleAll());
    expect(result.current.count).toBe(0);
    act(() => result.current.toggle("a"));
    act(() => result.current.clear());
    expect(result.current.count).toBe(0);
  });

  test("never reports an id that is not on the current page, and keeps page order", () => {
    const { result, rerender } = renderHook(({ ids }) => useRowSelection(ids), { initialProps: { ids: ["a", "b", "c"] } });
    act(() => result.current.toggle("c"));
    act(() => result.current.toggle("a"));
    expect(result.current.selectedIds).toEqual(["a", "c"]);
    rerender({ ids: ["b", "c", "d"] });
    expect(result.current.selectedIds).toEqual(["c"]);
    expect(result.current.isSelected("a")).toBe(false);
    rerender({ ids: [] });
    expect(result.current).toMatchObject({ count: 0, allSelected: false, selectedIds: [] });
  });

  test("an empty page is never 'all selected'", () => {
    const { result } = renderHook(() => useRowSelection([]));
    act(() => result.current.toggleAll());
    expect(result.current).toMatchObject({ count: 0, allSelected: false });
  });
});
