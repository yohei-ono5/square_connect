import { describe, expect, it } from "vitest";
import {
  createPromptInputs,
  maskLogitToAlpha,
  outputDimensions,
  selectionBoxFromPoints,
} from "./promptedBackgroundRemoval";

describe("maskLogitToAlpha", () => {
  it("uses zero as the SAM foreground boundary", () => {
    expect(maskLogitToAlpha(-1)).toBe(0);
    expect(maskLogitToAlpha(0)).toBe(128);
    expect(maskLogitToAlpha(1)).toBe(255);
  });

  it("clamps large logits", () => {
    expect(maskLogitToAlpha(-100)).toBe(0);
    expect(maskLogitToAlpha(100)).toBe(255);
  });
});

describe("createPromptInputs", () => {
  it("uses the freehand boundary bounds as the SAM box prompt", () => {
    expect(createPromptInputs({
      box: { x1: 0.1, y1: 0.2, x2: 0.8, y2: 0.9 },
      boundaryPoints: [{ x: 0.1, y: 0.2 }, { x: 0.8, y: 0.9 }],
    }, 1000, 500, 0.5)).toEqual({
      pointCoords: [50, 50, 400, 225, 0, 0],
      pointLabels: [2, 3, -1],
    });
  });
});

describe("selectionBoxFromPoints", () => {
  it("returns the bounds of a freehand selection", () => {
    expect(selectionBoxFromPoints([
      { x: 0.6, y: 0.1 },
      { x: 0.2, y: 0.8 },
      { x: 0.9, y: 0.4 },
    ])).toEqual({ x1: 0.2, y1: 0.1, x2: 0.9, y2: 0.8 });
  });

  it("returns null without points", () => {
    expect(selectionBoxFromPoints([])).toBeNull();
  });
});

describe("outputDimensions", () => {
  it("preserves the original pixel dimensions for selected background removal", () => {
    expect(outputDimensions(4032, 3024)).toEqual({ width: 4032, height: 3024 });
    expect(outputDimensions(1200, 1600)).toEqual({ width: 1200, height: 1600 });
  });
});
