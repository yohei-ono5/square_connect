import { describe, expect, it } from "vitest";
import { normalizeMaskValues } from "./backgroundRemoval";

describe("normalizeMaskValues", () => {
  it("normalizes model values to the full alpha range", () => {
    expect(Array.from(normalizeMaskValues(new Float32Array([-1, 0, 1])))).toEqual([0, 128, 255]);
  });

  it("returns a transparent mask for an unusable flat result", () => {
    expect(Array.from(normalizeMaskValues(new Float32Array([0.5, 0.5])))).toEqual([0, 0]);
  });
});
