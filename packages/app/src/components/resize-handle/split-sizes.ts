import { MIN_SPLIT_SIZE } from "@/stores/workspace-layout-constants";

interface ComputeResizeHandleSizesInput {
  sizes: number[];
  index: number;
  deltaRatio: number;
  minSize?: number;
}

export function computeResizeHandleSizes({
  sizes,
  index,
  deltaRatio,
  minSize,
}: ComputeResizeHandleSizesInput): number[] {
  "worklet";
  // Not a parameter default: a worklet binds captured values inside its body, after parameter
  // defaults evaluate, so on the UI thread `MIN_SPLIT_SIZE` would be undefined in the signature.
  const resolvedMinSize = minSize ?? MIN_SPLIT_SIZE;
  const nextSizes = sizes.slice();
  const leftSize = sizes[index];
  const rightSize = sizes[index + 1];
  if (leftSize === undefined || rightSize === undefined) {
    return nextSizes;
  }

  const pairSize = leftSize + rightSize;
  if (pairSize <= 0) {
    return nextSizes;
  }

  const adjacentMinSize = Math.min(resolvedMinSize, pairSize / 2);
  const nextLeftSize = Math.min(
    pairSize - adjacentMinSize,
    Math.max(adjacentMinSize, leftSize + deltaRatio),
  );
  nextSizes[index] = nextLeftSize;
  nextSizes[index + 1] = pairSize - nextLeftSize;
  return nextSizes;
}

export function prepareResizeHandleSizes(sizes: number[], index: number, minSize = MIN_SPLIT_SIZE) {
  const leftSize = sizes[index];
  const rightSize = sizes[index + 1];
  if (leftSize === undefined || rightSize === undefined || leftSize + rightSize <= 0) {
    const unchanged = sizes.slice();
    return (_deltaRatio: number) => unchanged;
  }

  const pairSize = leftSize + rightSize;
  const minLeftSize = Math.min(minSize, pairSize / 2);
  const maxLeftSize = pairSize - minLeftSize;
  let lastLeftSize: number | undefined;
  let lastPreview: number[];
  return (deltaRatio: number) => {
    const nextLeftSize = Math.min(maxLeftSize, Math.max(minLeftSize, leftSize + deltaRatio));
    if (Object.is(lastLeftSize, nextLeftSize)) return lastPreview;
    const nextSizes = sizes.slice();
    nextSizes[index] = nextLeftSize;
    nextSizes[index + 1] = pairSize - nextLeftSize;
    lastLeftSize = nextLeftSize;
    lastPreview = nextSizes;
    return nextSizes;
  };
}
