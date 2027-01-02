import { tokenizeQuery } from "@getpaseo/protocol/search/text-match";
import {
  TIER_EXACT,
  TIER_SUBSEQUENCE,
  buildTokenBoundaryChars,
  isBetterFieldScore,
  scoreTokenInField,
  tokenFieldScore,
} from "@/utils/token-field-score";

export interface SearchableCatalogEntry {
  id: string;
  title: string;
}

const compareTitleStrings = new Intl.Collator(undefined, { sensitivity: "base" }).compare;

interface ScoredEntry<T> {
  entry: T;
  tier: number;
  offset: number;
  spread: number;
}

function compareTitles(a: SearchableCatalogEntry, b: SearchableCatalogEntry): number {
  const titleA = a.title;
  const titleB = b.title;
  return titleA === titleB ? 0 : compareTitleStrings(titleA, titleB);
}

function compareScoredEntries<T extends SearchableCatalogEntry>(
  a: ScoredEntry<T>,
  b: ScoredEntry<T>,
): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.offset !== b.offset) return a.offset - b.offset;
  if (a.spread !== b.spread) return a.spread - b.spread;
  return compareTitles(a.entry, b.entry);
}

function scoreCatalogEntry(
  entry: SearchableCatalogEntry,
  tokens: readonly string[],
  firstChars: readonly string[],
  lastChars: readonly string[],
): boolean {
  const lowerTitle = entry.title.toLowerCase();
  let lowerId: string | undefined;
  let totalTier = TIER_EXACT;
  let totalOffset = 0;
  let totalSpread = 0;
  const tokenCount = tokens.length;

  for (let t = 0; t < tokenCount; t += 1) {
    const token = tokens[t];
    const firstChar = firstChars[t];
    const lastChar = lastChars[t];

    let bestTier = 7;
    let bestOffset = 0;
    let bestSpread = 0;
    let matched = false;

    if (scoreTokenInField(token, firstChar, lastChar, lowerTitle)) {
      if (tokenFieldScore.tier === TIER_EXACT) {
        totalSpread += token.length;
        continue;
      }
      bestTier = tokenFieldScore.tier;
      bestOffset = tokenFieldScore.offset;
      bestSpread = tokenFieldScore.spread;
      matched = true;
    }

    if (lowerId === undefined) lowerId = entry.id.toLowerCase();
    if (
      scoreTokenInField(token, firstChar, lastChar, lowerId, bestTier >= TIER_SUBSEQUENCE) &&
      isBetterFieldScore(matched, bestTier, bestOffset, bestSpread)
    ) {
      bestTier = tokenFieldScore.tier;
      bestOffset = tokenFieldScore.offset;
      bestSpread = tokenFieldScore.spread;
      matched = true;
    }

    if (!matched) return false;
    totalTier += bestTier;
    totalOffset += bestOffset;
    totalSpread += bestSpread;
  }

  tokenFieldScore.tier = totalTier;
  tokenFieldScore.offset = totalOffset;
  tokenFieldScore.spread = totalSpread;
  return true;
}

/**
 * Orders the Add provider catalog. Without a query the list is alphabetical by
 * name. With a query it uses the pickers' ranked matcher over the fields the
 * tile shows (name and id), best match first, ties alphabetical.
 */
export function rankProviderCatalog<T extends SearchableCatalogEntry>(
  entries: readonly T[],
  query: string,
): T[] {
  if (entries.length === 0) return [];
  if (query.length === 0) {
    return entries.length === 1 ? [entries[0]] : entries.slice().sort(compareTitles);
  }
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) {
    return entries.length === 1 ? [entries[0]] : entries.slice().sort(compareTitles);
  }

  const { firstChars, lastChars } = buildTokenBoundaryChars(tokens);

  const scored: ScoredEntry<T>[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (scoreCatalogEntry(entry, tokens, firstChars, lastChars)) {
      scored.push({
        entry,
        tier: tokenFieldScore.tier,
        offset: tokenFieldScore.offset,
        spread: tokenFieldScore.spread,
      });
    }
  }

  if (scored.length === 0) return [];
  if (scored.length === 1) return [scored[0].entry];

  scored.sort(compareScoredEntries);
  const ranked: T[] = [];
  for (let i = 0; i < scored.length; i += 1) {
    ranked.push(scored[i].entry);
  }
  return ranked;
}
