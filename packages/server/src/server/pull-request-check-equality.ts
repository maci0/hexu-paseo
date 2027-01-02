export interface PullRequestCheckLike {
  readonly name: string;
  readonly status: string;
  readonly url?: string | null;
  readonly workflow?: string;
  readonly duration?: string;
  readonly checkRunId?: number;
  readonly workflowRunId?: number;
  readonly traits?: readonly string[];
}

export function pullRequestChecksEqual(
  a: readonly PullRequestCheckLike[] | undefined,
  b: readonly PullRequestCheckLike[] | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  const len = a.length;
  if (len !== b.length) return false;
  for (let i = 0; i < len; i++) {
    const itemA = a[i];
    const itemB = b[i];
    if (itemA === itemB) continue;
    if (
      itemA === undefined ||
      itemB === undefined ||
      itemA.name !== itemB.name ||
      itemA.status !== itemB.status ||
      itemA.url !== itemB.url ||
      itemA.workflow !== itemB.workflow ||
      itemA.duration !== itemB.duration ||
      !jsonOptionalNumberEquals(itemA.checkRunId, itemB.checkRunId) ||
      !jsonOptionalNumberEquals(itemA.workflowRunId, itemB.workflowRunId) ||
      !optionalStringArraysEqual(itemA.traits, itemB.traits)
    ) {
      return false;
    }
  }
  return true;
}

function optionalStringArraysEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function jsonNullableNumberEquals(a: number | null, b: number | null): boolean {
  if (a === b) return true;
  return (a === null || !Number.isFinite(a)) && (b === null || !Number.isFinite(b));
}

export function jsonOptionalNumberEquals(a: number | undefined, b: number | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return !Number.isFinite(a) && !Number.isFinite(b);
}

function isJsonNullLike(value: unknown): boolean {
  return value === null || (typeof value === "number" && !Number.isFinite(value));
}

function isJsonOmitted(value: unknown): boolean {
  return value === undefined || typeof value === "function" || typeof value === "symbol";
}

export function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) {
    return isJsonNullLike(a) && isJsonNullLike(b);
  }
  const typeA = typeof a;
  const typeB = typeof b;
  if (typeA === "number" && typeB === "number") {
    return !Number.isFinite(a) && !Number.isFinite(b);
  }
  if (typeA !== "object" || typeB !== "object") {
    return false;
  }

  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aHasToJson = typeof aObj.toJSON === "function";
  const bHasToJson = typeof bObj.toJSON === "function";
  if (aHasToJson || bHasToJson) {
    const aJson = aHasToJson ? (aObj.toJSON as () => unknown)() : a;
    const bJson = bHasToJson ? (bObj.toJSON as () => unknown)() : b;
    return jsonValuesEqual(aJson, bJson);
  }

  const aIsArray = Array.isArray(a);
  const bIsArray = Array.isArray(b);
  if (aIsArray || bIsArray) {
    return aIsArray && bIsArray && jsonArraysEqual(a, b);
  }

  return jsonObjectsEqual(aObj, bObj);
}

function jsonArraysEqual(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const elemA = a[i];
    const elemB = b[i];
    if (elemA === elemB) continue;
    const nullA = isJsonNullLike(elemA) || isJsonOmitted(elemA);
    const nullB = isJsonNullLike(elemB) || isJsonOmitted(elemB);
    if (nullA || nullB) {
      if (nullA && nullB) continue;
      return false;
    }
    if (!jsonValuesEqual(elemA, elemB)) return false;
  }
  return true;
}

function jsonObjectsEqual(aObj: Record<string, unknown>, bObj: Record<string, unknown>): boolean {
  let countA = 0;
  for (const key in aObj) {
    if (!Object.prototype.hasOwnProperty.call(aObj, key)) continue;
    const valA = aObj[key];
    if (isJsonOmitted(valA)) continue;
    countA++;
    if (!Object.prototype.hasOwnProperty.call(bObj, key)) return false;
    const valB = bObj[key];
    if (isJsonOmitted(valB)) return false;
    if (!jsonValuesEqual(valA, valB)) return false;
  }

  let countB = 0;
  for (const key in bObj) {
    if (!Object.prototype.hasOwnProperty.call(bObj, key)) continue;
    if (isJsonOmitted(bObj[key])) continue;
    countB++;
  }

  return countA === countB;
}
