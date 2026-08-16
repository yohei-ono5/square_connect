import { describe, expect, it } from "vitest";
import {
  backgroundCheckWidth,
  refineForegroundByBackgroundColor,
  rgbToLab,
} from "./backgroundColorRefinement";

function pixels(colors: Array<[number, number, number]>): Uint8ClampedArray {
  return new Uint8ClampedArray(colors.flatMap(([red, green, blue]) => [red, green, blue, 255]));
}

describe("rgbToLab", () => {
  it("keeps perceptually different colors apart", () => {
    const red = rgbToLab(240, 40, 40);
    const black = rgbToLab(20, 20, 20);
    expect(Math.hypot(red.l - black.l, red.a - black.a, red.b - black.b)).toBeGreaterThan(30);
  });
});

describe("backgroundCheckWidth", () => {
  it("keeps the inner check band between 5 and 15 analysis pixels", () => {
    expect(backgroundCheckWidth(200, 100)).toBe(5);
    expect(backgroundCheckWidth(640, 500)).toBe(10);
    expect(backgroundCheckWidth(2000, 1000)).toBe(15);
  });
});

describe("refineForegroundByBackgroundColor", () => {
  it("removes matching background that continues inside a loose selection", () => {
    const red: [number, number, number] = [240, 45, 45];
    const denim: [number, number, number] = [35, 38, 48];
    const result = refineForegroundByBackgroundColor({
      rgba: pixels([
        red, red, denim, denim,
        red, red, denim, denim,
        red, red, denim, denim,
      ]),
      width: 4,
      height: 3,
      insideMask: new Uint8ClampedArray([
        0, 255, 255, 255,
        0, 255, 255, 255,
        0, 255, 255, 255,
      ]),
      samAlpha: new Uint8ClampedArray(12).fill(220),
    });
    expect(Array.from(result)).toEqual([
      0, 0, 255, 255,
      0, 0, 255, 255,
      0, 0, 255, 255,
    ]);
  });

  it("keeps an enclosed patch even when it matches the background color", () => {
    const red: [number, number, number] = [240, 45, 45];
    const denim: [number, number, number] = [35, 38, 48];
    const result = refineForegroundByBackgroundColor({
      rgba: pixels([
        red, denim, denim, denim, denim,
        red, denim, red, denim, denim,
        red, denim, denim, denim, denim,
      ]),
      width: 5,
      height: 3,
      insideMask: new Uint8ClampedArray([
        0, 255, 255, 255, 255,
        0, 255, 255, 255, 255,
        0, 255, 255, 255, 255,
      ]),
      samAlpha: new Uint8ClampedArray(15).fill(220),
    });
    expect(result[7]).toBe(255);
  });

  it("removes different background areas connected from separate sides", () => {
    const white: [number, number, number] = [245, 245, 242];
    const red: [number, number, number] = [238, 52, 48];
    const denim: [number, number, number] = [34, 37, 46];
    const result = refineForegroundByBackgroundColor({
      rgba: pixels([
        white, white, denim, denim, red,
        white, denim, denim, red, red,
        white, denim, denim, denim, red,
      ]),
      width: 5,
      height: 3,
      insideMask: new Uint8ClampedArray([
        0, 255, 255, 255, 0,
        0, 255, 255, 255, 0,
        0, 255, 255, 255, 0,
      ]),
      samAlpha: new Uint8ClampedArray(15).fill(220),
    });
    expect(Array.from(result)).toEqual([
      0, 0, 255, 255, 0,
      0, 255, 255, 0, 0,
      0, 255, 255, 255, 0,
    ]);
  });

  it("does not learn product colors that also occur outside a rough selection", () => {
    const red: [number, number, number] = [238, 52, 48];
    const denim: [number, number, number] = [34, 37, 46];
    const result = refineForegroundByBackgroundColor({
      rgba: pixels([
        red, red, red, red, denim,
        red, red, denim, denim, denim,
        red, red, denim, denim, denim,
        red, red, denim, denim, denim,
      ]),
      width: 5,
      height: 4,
      insideMask: new Uint8ClampedArray([
        0, 0, 0, 0, 0,
        0, 255, 255, 255, 255,
        0, 255, 255, 255, 255,
        0, 255, 255, 255, 255,
      ]),
      samAlpha: new Uint8ClampedArray(20).fill(220),
    });
    expect(Array.from(result)).toEqual([
      0, 0, 0, 0, 0,
      0, 0, 255, 255, 255,
      0, 0, 255, 255, 255,
      0, 0, 255, 255, 255,
    ]);
  });

  it("falls back to the rough selection when color removal becomes destructive", () => {
    const red: [number, number, number] = [238, 52, 48];
    const result = refineForegroundByBackgroundColor({
      rgba: pixels([
        red, red, red, red,
        red, red, red, red,
      ]),
      width: 4,
      height: 2,
      insideMask: new Uint8ClampedArray([
        0, 255, 255, 255,
        0, 255, 255, 255,
      ]),
      samAlpha: new Uint8ClampedArray(8),
    });
    expect(Array.from(result)).toEqual([
      0, 255, 255, 255,
      0, 255, 255, 255,
    ]);
  });

  it("removes a background-colored fringe without entering the product", () => {
    const red: [number, number, number] = [238, 52, 48];
    const pinkFringe: [number, number, number] = [232, 111, 112];
    const denim: [number, number, number] = [34, 37, 46];
    const result = refineForegroundByBackgroundColor({
      rgba: pixels([
        red, pinkFringe, pinkFringe, denim, denim,
        red, pinkFringe, pinkFringe, denim, denim,
        red, pinkFringe, pinkFringe, denim, denim,
      ]),
      width: 5,
      height: 3,
      insideMask: new Uint8ClampedArray([
        0, 255, 255, 255, 255,
        0, 255, 255, 255, 255,
        0, 255, 255, 255, 255,
      ]),
      samAlpha: new Uint8ClampedArray(15).fill(220),
    });
    expect(Array.from(result)).toEqual([
      0, 0, 0, 255, 255,
      0, 0, 0, 255, 255,
      0, 0, 0, 255, 255,
    ]);
  });

  it("never follows a matching background color beyond the inner check band", () => {
    const red: [number, number, number] = [238, 52, 48];
    const denim: [number, number, number] = [34, 37, 46];
    const result = refineForegroundByBackgroundColor({
      rgba: pixels([
        red, red,
        red, red, red, red, red, red,
        denim, denim, denim, denim, denim, denim,
      ]),
      width: 14,
      height: 1,
      insideMask: new Uint8ClampedArray([
        0, 0,
        255, 255, 255, 255, 255, 255,
        255, 255, 255, 255, 255, 255,
      ]),
      samAlpha: new Uint8ClampedArray(14),
    });
    expect(Array.from(result)).toEqual([
      0, 0,
      0, 0, 0, 0, 0, 255,
      255, 255, 255, 255, 255, 255,
    ]);
  });
});
