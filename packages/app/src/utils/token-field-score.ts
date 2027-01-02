export const TIER_EXACT = 0;
export const TIER_WHOLE_WORD = 1;
export const TIER_PREFIX = 2;
export const TIER_WORD_START = 3;
export const TIER_SUBSTRING = 4;
export const TIER_SUBSEQUENCE = 5;

const UNICODE_WHITESPACE = /\s/u;

/**
 * Reusable synchronous scratch score populated by `scoreTokenInField` and
 * `scorePreparedFourFields` when they return true, avoiding per-field and
 * per-token MatchScore allocations on ranking hot paths.
 */
export const tokenFieldScore = { tier: 0, offset: 0, spread: 0 };

function isWordBoundaryCode(code: number): boolean {
  return !((code >= 97 && code <= 122) || (code >= 48 && code <= 57));
}

function isWhitespaceAt(text: string, index: number, code: number): boolean {
  if (code < 128) {
    return code === 32 || (code >= 9 && code <= 13);
  }
  return UNICODE_WHITESPACE.test(text[index]);
}

function scoreSubstringInField(token: string, text: string, firstFound: number): boolean {
  const textLen = text.length;
  const tokenLen = token.length;
  const maxPos = textLen - tokenLen;
  let found = firstFound;
  let bestTier = TIER_SUBSEQUENCE;
  let bestOffset = -1;
  while (found !== -1) {
    const startsAtBoundary = found === 0 || isWordBoundaryCode(text.charCodeAt(found - 1));
    const endPos = found + tokenLen;
    if (startsAtBoundary && (endPos === textLen || isWordBoundaryCode(text.charCodeAt(endPos)))) {
      tokenFieldScore.tier = TIER_WHOLE_WORD;
      tokenFieldScore.offset = found;
      tokenFieldScore.spread = tokenLen;
      return true;
    }
    let tier = TIER_SUBSTRING;
    if (found === 0) tier = TIER_PREFIX;
    else if (startsAtBoundary) tier = TIER_WORD_START;
    if (tier < bestTier) {
      bestTier = tier;
      bestOffset = found;
    }
    if (found >= maxPos) break;
    found = text.indexOf(token, found + 1);
  }
  tokenFieldScore.tier = bestTier;
  tokenFieldScore.offset = bestOffset;
  tokenFieldScore.spread = tokenLen;
  return true;
}

function scoreSubsequenceInField(
  token: string,
  firstChar: string,
  lastChar: string,
  text: string,
): boolean {
  const tokenLen = token.length;
  if (tokenLen <= 1) return false;
  let start = text.indexOf(firstChar, 0);
  if (start === -1) return false;
  const end = text.lastIndexOf(lastChar);
  const latestStart = end - tokenLen + 1;
  if (start > latestStart) return false;

  while (start !== -1 && start <= latestStart) {
    let queryIndex = 1;
    let index = start + 1;
    let targetCode = token.charCodeAt(1);
    while (queryIndex < tokenLen && index <= end) {
      const code = text.charCodeAt(index);
      index += 1;
      if (isWhitespaceAt(text, index - 1, code)) break;
      if (code === targetCode) {
        queryIndex += 1;
        if (queryIndex < tokenLen) targetCode = token.charCodeAt(queryIndex);
      }
    }
    if (queryIndex === tokenLen) {
      tokenFieldScore.tier = TIER_SUBSEQUENCE;
      tokenFieldScore.offset = start;
      tokenFieldScore.spread = index - start;
      return true;
    }
    start = text.indexOf(firstChar, index);
  }
  return false;
}

/**
 * Score a single pre-lowercased, non-empty, whitespace-free token against a pre-lowercased field.
 * Mirrors `scoreMatch(token, text)` with default options (`fuzzy: null`, `subsequence: true`).
 * Writes results into `tokenFieldScore` and returns true on match.
 */
export function scoreTokenInField(
  token: string,
  firstChar: string,
  lastChar: string,
  text: string,
  allowSubsequence = true,
): boolean {
  const textLen = text.length;
  const tokenLen = token.length;
  if (textLen < tokenLen) return false;
  if (textLen === tokenLen) {
    if (text === token) {
      tokenFieldScore.tier = TIER_EXACT;
      tokenFieldScore.offset = 0;
      tokenFieldScore.spread = tokenLen;
      return true;
    }
    return false;
  }

  const found = text.indexOf(token, 0);
  if (found !== -1) {
    return scoreSubstringInField(token, text, found);
  }
  if (!allowSubsequence) return false;
  return scoreSubsequenceInField(token, firstChar, lastChar, text);
}

export function isBetterFieldScore(
  matched: boolean,
  bestTier: number,
  bestOffset: number,
  bestSpread: number,
): boolean {
  const tier = tokenFieldScore.tier;
  if (!matched || tier === TIER_EXACT || tier < bestTier) return true;
  if (tier > bestTier) return false;
  const offset = tokenFieldScore.offset;
  if (offset !== bestOffset) return offset < bestOffset;
  return tokenFieldScore.spread < bestSpread;
}

export function buildTokenBoundaryChars(tokens: readonly string[]): {
  firstChars: string[];
  lastChars: string[];
} {
  const firstChars: string[] = [];
  const lastChars: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    firstChars.push(token[0]);
    lastChars.push(token[token.length - 1]);
  }
  return { firstChars, lastChars };
}

function bestTokenScoreInFourFields(
  token: string,
  firstChar: string,
  lastChar: string,
  f0: string,
  f1: string,
  f2: string,
  f3: string,
): boolean {
  let bestTier = 7;
  let bestOffset = 0;
  let bestSpread = 0;
  let matched = false;

  if (scoreTokenInField(token, firstChar, lastChar, f0, true)) {
    bestTier = tokenFieldScore.tier;
    bestOffset = tokenFieldScore.offset;
    bestSpread = tokenFieldScore.spread;
    matched = true;
    if (bestTier === TIER_EXACT) return true;
  }

  if (
    f1 !== f0 &&
    scoreTokenInField(token, firstChar, lastChar, f1, bestTier >= TIER_SUBSEQUENCE) &&
    isBetterFieldScore(matched, bestTier, bestOffset, bestSpread)
  ) {
    bestTier = tokenFieldScore.tier;
    bestOffset = tokenFieldScore.offset;
    bestSpread = tokenFieldScore.spread;
    matched = true;
    if (bestTier === TIER_EXACT) return true;
  }

  if (
    scoreTokenInField(token, firstChar, lastChar, f2, bestTier >= TIER_SUBSEQUENCE) &&
    isBetterFieldScore(matched, bestTier, bestOffset, bestSpread)
  ) {
    bestTier = tokenFieldScore.tier;
    bestOffset = tokenFieldScore.offset;
    bestSpread = tokenFieldScore.spread;
    matched = true;
    if (bestTier === TIER_EXACT) return true;
  }

  if (
    f3.length > 0 &&
    scoreTokenInField(token, firstChar, lastChar, f3, bestTier >= TIER_SUBSEQUENCE) &&
    isBetterFieldScore(matched, bestTier, bestOffset, bestSpread)
  ) {
    bestTier = tokenFieldScore.tier;
    bestOffset = tokenFieldScore.offset;
    bestSpread = tokenFieldScore.spread;
    matched = true;
  }

  if (!matched) return false;
  tokenFieldScore.tier = bestTier;
  tokenFieldScore.offset = bestOffset;
  tokenFieldScore.spread = bestSpread;
  return true;
}

/**
 * Score four pre-lowercased fields against pre-tokenized query tokens.
 * On match, writes the accumulated score into `tokenFieldScore` and returns true.
 */
export function scorePreparedFourFields(
  tokens: readonly string[],
  firstChars: readonly string[],
  lastChars: readonly string[],
  f0: string,
  f1: string,
  f2: string,
  f3: string,
): boolean {
  let totalTier = TIER_EXACT;
  let totalOffset = 0;
  let totalSpread = 0;
  const tokenCount = tokens.length;

  for (let t = 0; t < tokenCount; t += 1) {
    if (!bestTokenScoreInFourFields(tokens[t], firstChars[t], lastChars[t], f0, f1, f2, f3)) {
      return false;
    }
    totalTier += tokenFieldScore.tier;
    totalOffset += tokenFieldScore.offset;
    totalSpread += tokenFieldScore.spread;
  }

  tokenFieldScore.tier = totalTier;
  tokenFieldScore.offset = totalOffset;
  tokenFieldScore.spread = totalSpread;
  return true;
}
