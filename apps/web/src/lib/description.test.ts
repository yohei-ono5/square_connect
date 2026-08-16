import { describe, expect, it } from "vitest";
import { buildDescription } from "@square-connect/shared";

describe("buildDescription", () => {
  it("starts with the product name and does not include the SKU", () => {
    const item = {
      title: "STUSSY Tシャツ",
      mgmtNo: "01269",
      size: "L",
      condition: "B" as const,
      measurements: null,
    };
    const description = buildDescription(item);

    expect(description.split("\n")[0]).toBe("STUSSY Tシャツ");
    expect(description).not.toContain("01269");
  });

  it("includes all entered pants measurements", () => {
    const description = buildDescription({
      title: "デニムパンツ",
      size: "W32",
      condition: "B",
      measurements: null,
      pantsMeasurements: {
        waistCm: 82,
        riseCm: 29.5,
        inseamCm: 75,
        thighCm: 58,
        hemCm: 42,
      },
    });

    expect(description).toContain("ウエスト：82cm");
    expect(description).toContain("股上：29.5cm");
    expect(description).toContain("股下：75cm");
    expect(description).toContain("もも周り：58cm");
    expect(description).toContain("裾周り：42cm");
  });

  it("does not mix tops measurements into a pants description", () => {
    const description = buildDescription({
      title: "パンツ",
      size: "M",
      condition: "A",
      measurements: {
        shoulderCm: 45,
        chestCm: 52,
        lengthCm: 68,
        sleeveCm: 22,
      },
      pantsMeasurements: {
        waistCm: 80,
        riseCm: null,
        inseamCm: 72,
        thighCm: null,
        hemCm: null,
      },
    });

    expect(description).toContain("ウエスト：80cm");
    expect(description).toContain("股下：72cm");
    expect(description).not.toContain("肩幅：");
    expect(description).not.toContain("身幅：");
    expect(description).not.toContain("着丈：");
    expect(description).not.toContain("袖丈：");
  });
});
