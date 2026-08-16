type RefinementInput = {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  insideMask: Uint8ClampedArray;
  samAlpha: Uint8ClampedArray;
};

type LabColor = { l: number; a: number; b: number };

type ColorBucket = {
  outsideCount: number;
  insideCount: number;
  red: number;
  green: number;
  blue: number;
};

const MAX_BACKGROUND_COLORS = 12;
const MIN_OUTSIDE_TO_INSIDE_RATIO = 1.8;
const MIN_RETAINED_FOREGROUND_RATIO = 0.25;
const FRINGE_CLEANUP_PASSES = 3;

export function backgroundCheckWidth(width: number, height: number): number {
  return Math.max(5, Math.min(15, Math.round(Math.min(width, height) * 0.02)));
}

function srgbToLinear(value: number): number {
  const normalized = value / 255;
  return normalized <= 0.04045
    ? normalized / 12.92
    : ((normalized + 0.055) / 1.055) ** 2.4;
}

export function rgbToLab(red: number, green: number, blue: number): LabColor {
  const linearRed = srgbToLinear(red);
  const linearGreen = srgbToLinear(green);
  const linearBlue = srgbToLinear(blue);
  const x = (linearRed * 0.4124564 + linearGreen * 0.3575761 + linearBlue * 0.1804375) / 0.95047;
  const y = linearRed * 0.2126729 + linearGreen * 0.7151522 + linearBlue * 0.072175;
  const z = (linearRed * 0.0193339 + linearGreen * 0.119192 + linearBlue * 0.9503041) / 1.08883;
  const transform = (value: number) => value > 0.008856
    ? Math.cbrt(value)
    : 7.787 * value + 16 / 116;
  const transformedX = transform(x);
  const transformedY = transform(y);
  const transformedZ = transform(z);
  return {
    l: 116 * transformedY - 16,
    a: 500 * (transformedX - transformedY),
    b: 200 * (transformedY - transformedZ),
  };
}

function colorDistance(first: LabColor, second: LabColor): number {
  return Math.hypot(first.l - second.l, first.a - second.a, first.b - second.b);
}

function backgroundColors(
  rgba: Uint8ClampedArray,
  insideMask: Uint8ClampedArray,
): LabColor[] {
  const buckets = new Map<number, ColorBucket>();
  let outsidePixelCount = 0;
  let insidePixelCount = 0;
  for (let index = 0; index < insideMask.length; index += 1) {
    const rgbaIndex = index * 4;
    const red = rgba[rgbaIndex];
    const green = rgba[rgbaIndex + 1];
    const blue = rgba[rgbaIndex + 2];
    const key = (red >> 4) << 8 | (green >> 4) << 4 | (blue >> 4);
    const bucket = buckets.get(key) ?? {
      outsideCount: 0,
      insideCount: 0,
      red: 0,
      green: 0,
      blue: 0,
    };
    if (insideMask[index] > 127) {
      bucket.insideCount += 1;
      insidePixelCount += 1;
    } else {
      bucket.outsideCount += 1;
      bucket.red += red;
      bucket.green += green;
      bucket.blue += blue;
      outsidePixelCount += 1;
    }
    buckets.set(key, bucket);
  }

  if (outsidePixelCount === 0 || insidePixelCount === 0) return [];
  const minimumOutsideCount = Math.max(
    2,
    Math.min(128, Math.round(outsidePixelCount * 0.001)),
  );
  const rateSmoothing = 0.0005;
  return [...buckets.values()]
    .map((bucket) => {
      const outsideRate = bucket.outsideCount / outsidePixelCount;
      const insideRate = bucket.insideCount / insidePixelCount;
      return {
        bucket,
        ratio: (outsideRate + rateSmoothing) / (insideRate + rateSmoothing),
      };
    })
    // 商品が画像端に触れる部分アップでは、囲み外にも生地色が含まれる。
    // 外側に明確に偏る色だけを背景候補にし、生地色の誤学習を防ぐ。
    .filter(({ bucket, ratio }) => (
      bucket.outsideCount >= minimumOutsideCount
      && ratio >= MIN_OUTSIDE_TO_INSIDE_RATIO
    ))
    .sort((first, second) => (
      second.ratio * Math.sqrt(second.bucket.outsideCount)
      - first.ratio * Math.sqrt(first.bucket.outsideCount)
    ))
    .slice(0, MAX_BACKGROUND_COLORS)
    .map(({ bucket }) => rgbToLab(
      bucket.red / bucket.outsideCount,
      bucket.green / bucket.outsideCount,
      bucket.blue / bucket.outsideCount,
    ));
}

function pixelLab(rgba: Uint8ClampedArray, index: number): LabColor {
  const rgbaIndex = index * 4;
  return rgbToLab(rgba[rgbaIndex], rgba[rgbaIndex + 1], rgba[rgbaIndex + 2]);
}

function closestDistance(color: LabColor, colors: LabColor[]): number {
  let closest = Number.POSITIVE_INFINITY;
  for (const candidate of colors) closest = Math.min(closest, colorDistance(color, candidate));
  return closest;
}

function removeConnectedFringe(
  isBackground: Uint8Array,
  distanceFromOutside: Int16Array,
  maximumDistance: number,
  getLab: (index: number) => LabColor,
  prototypes: LabColor[],
  samAlpha: Uint8ClampedArray,
  width: number,
  height: number,
) {
  const pixelCount = width * height;
  const offsets = [-1, 1, -width, width];

  // 通常の背景判定で残りやすい、背景色と商品色が混ざった境界だけを数px除去する。
  // 背景へ接続している画素に限定するため、商品内部の同系色の柄には広がらない。
  for (let pass = 0; pass < FRINGE_CLEANUP_PASSES; pass += 1) {
    const addedIndices: number[] = [];
    const addedDistances: number[] = [];
    for (let index = 0; index < pixelCount; index += 1) {
      if (isBackground[index]) continue;
      const x = index % width;
      let nextDistance = Number.POSITIVE_INFINITY;
      for (const offset of offsets) {
        const neighbor = index + offset;
        if (neighbor < 0 || neighbor >= pixelCount || !isBackground[neighbor]) continue;
        const neighborX = neighbor % width;
        if ((offset === -1 || offset === 1) && Math.abs(x - neighborX) !== 1) continue;
        nextDistance = Math.min(nextDistance, distanceFromOutside[neighbor] + 1);
      }
      if (nextDistance > maximumDistance) continue;

      const samConfidence = samAlpha[index] / 255;
      const fringeLimit = 42 - samConfidence * 8;
      if (closestDistance(getLab(index), prototypes) > fringeLimit) continue;
      addedIndices.push(index);
      addedDistances.push(nextDistance);
    }
    if (addedIndices.length === 0) break;
    for (let index = 0; index < addedIndices.length; index += 1) {
      const pixelIndex = addedIndices[index];
      isBackground[pixelIndex] = 1;
      distanceFromOutside[pixelIndex] = addedDistances[index];
    }
  }
}

export function refineForegroundByBackgroundColor({
  rgba,
  width,
  height,
  insideMask,
  samAlpha,
}: RefinementInput): Uint8ClampedArray {
  const pixelCount = width * height;
  if (rgba.length !== pixelCount * 4
    || insideMask.length !== pixelCount
    || samAlpha.length !== pixelCount) {
    throw new Error("背景色解析の画像サイズが一致しません");
  }

  const prototypes = backgroundColors(rgba, insideMask);
  if (prototypes.length === 0) return insideMask.slice();

  // 囲みの外側を確実な背景として開始し、色が連続する場所だけ内側へ広げる。
  const isBackground = new Uint8Array(pixelCount);
  const distanceFromOutside = new Int16Array(pixelCount);
  distanceFromOutside.fill(-1);
  const maximumDistance = backgroundCheckWidth(width, height);
  const queue = new Int32Array(pixelCount);
  let queueHead = 0;
  let queueTail = 0;
  for (let index = 0; index < pixelCount; index += 1) {
    if (insideMask[index] > 127) continue;
    isBackground[index] = 1;
    distanceFromOutside[index] = 0;
    queue[queueTail] = index;
    queueTail += 1;
  }

  const labCache = new Array<LabColor | undefined>(pixelCount);
  const getLab = (index: number) => {
    labCache[index] ??= pixelLab(rgba, index);
    return labCache[index];
  };
  const offsets = [-1, 1, -width, width];

  while (queueHead < queueTail) {
    const currentIndex = queue[queueHead];
    queueHead += 1;
    if (distanceFromOutside[currentIndex] >= maximumDistance) continue;
    const currentX = currentIndex % width;
    const currentColor = getLab(currentIndex);

    for (const offset of offsets) {
      const nextIndex = currentIndex + offset;
      if (nextIndex < 0 || nextIndex >= pixelCount || isBackground[nextIndex]) continue;
      const nextX = nextIndex % width;
      if ((offset === -1 || offset === 1) && Math.abs(currentX - nextX) !== 1) continue;

      const nextColor = getLab(nextIndex);
      const samConfidence = samAlpha[nextIndex] / 255;
      const localLimit = 27 - samConfidence * 8;
      const prototypeLimit = 30 - samConfidence * 9;
      if (colorDistance(currentColor, nextColor) > localLimit
        || closestDistance(nextColor, prototypes) > prototypeLimit) continue;

      isBackground[nextIndex] = 1;
      distanceFromOutside[nextIndex] = distanceFromOutside[currentIndex] + 1;
      queue[queueTail] = nextIndex;
      queueTail += 1;
    }
  }

  removeConnectedFringe(
    isBackground,
    distanceFromOutside,
    maximumDistance,
    getLab,
    prototypes,
    samAlpha,
    width,
    height,
  );

  const foregroundAlpha = new Uint8ClampedArray(pixelCount);
  let insidePixelCount = 0;
  let retainedPixelCount = 0;
  for (let index = 0; index < pixelCount; index += 1) {
    if (insideMask[index] <= 127) continue;
    insidePixelCount += 1;
    if (isBackground[index]) continue;
    foregroundAlpha[index] = 255;
    retainedPixelCount += 1;
  }

  // 色判定が商品まで背景とみなし、全面白抜きに近づいた場合は安全側へ戻す。
  if (insidePixelCount > 0
    && retainedPixelCount / insidePixelCount < MIN_RETAINED_FOREGROUND_RATIO) {
    return insideMask.slice();
  }
  return foregroundAlpha;
}
