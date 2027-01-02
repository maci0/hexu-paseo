import { tokenizeQuery } from "@getpaseo/protocol/search/text-match";
import {
  TIER_EXACT,
  TIER_SUBSEQUENCE,
  buildTokenBoundaryChars,
  isBetterFieldScore,
  scoreTokenInField,
  tokenFieldScore,
} from "@/utils/token-field-score";

interface PreparedEntry<T> {
  item: T;
  fields: string[];
}

interface RankModelsCache<T> {
  length: number;
  entries: PreparedEntry<T>[];
  lastKey: string;
  lastMatches: PreparedEntry<T>[];
  lastRanked: T[];
}

interface ScoredItem<T> {
  item: T;
  tier: number;
  offset: number;
  spread: number;
}

const cacheByItems = new WeakMap<readonly unknown[], WeakMap<object, RankModelsCache<unknown>>>();

function getCache<T>(
  items: readonly T[],
  fields: (item: T) => readonly string[],
): RankModelsCache<T> | undefined {
  const byFields = cacheByItems.get(items);
  const cached = byFields?.get(fields) as RankModelsCache<T> | undefined;
  return cached && cached.length === items.length ? cached : undefined;
}

function setCache<T>(
  items: readonly T[],
  fields: (item: T) => readonly string[],
  cache: RankModelsCache<T>,
): void {
  let byFields = cacheByItems.get(items);
  if (!byFields) {
    byFields = new WeakMap();
    cacheByItems.set(items, byFields);
  }
  byFields.set(fields, cache as RankModelsCache<unknown>);
}

function lowercaseFields(raw: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    out.push(raw[i].toLowerCase());
  }
  return out;
}

function scorePreparedFields(
  tokens: readonly string[],
  firstChars: readonly string[],
  lastChars: readonly string[],
  fields: readonly string[],
): boolean {
  let totalTier = TIER_EXACT;
  let totalOffset = 0;
  let totalSpread = 0;
  const tokenCount = tokens.length;
  const fieldCount = fields.length;

  for (let t = 0; t < tokenCount; t += 1) {
    const token = tokens[t];
    const firstChar = firstChars[t];
    const lastChar = lastChars[t];
    let bestTier = 7;
    let bestOffset = 0;
    let bestSpread = 0;
    let matched = false;

    for (let f = 0; f < fieldCount; f += 1) {
      if (!scoreTokenInField(token, firstChar, lastChar, fields[f], bestTier >= TIER_SUBSEQUENCE)) {
        continue;
      }
      if (tokenFieldScore.tier === TIER_EXACT) {
        bestTier = TIER_EXACT;
        bestOffset = 0;
        bestSpread = token.length;
        matched = true;
        break;
      }
      if (isBetterFieldScore(matched, bestTier, bestOffset, bestSpread)) {
        bestTier = tokenFieldScore.tier;
        bestOffset = tokenFieldScore.offset;
        bestSpread = tokenFieldScore.spread;
        matched = true;
      }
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

function compareScoredItems<T>(a: ScoredItem<T>, b: ScoredItem<T>): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.offset !== b.offset) return a.offset - b.offset;
  return a.spread - b.spread;
}

/**
 * Filter and rank `items` against `query` using the shared text-match scoring tiers.
 * Preserves input order for equal scores and returns `items` unchanged for empty/whitespace queries.
 */
export function rankModels<T>(items: T[], query: string, fields: (item: T) => string[]): T[] {
  if (!query || items.length === 0) return items;
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return items;

  const key = tokens.join(" ");
  const existing = getCache(items, fields);
  if (existing && existing.lastKey === key) {
    return existing.lastRanked;
  }

  const { firstChars, lastChars } = buildTokenBoundaryChars(tokens);

  const scored: ScoredItem<T>[] = [];
  const matches: PreparedEntry<T>[] = [];
  let entries: PreparedEntry<T>[];

  if (existing) {
    entries = existing.entries;
    const source =
      existing.lastKey.length > 0 && key.startsWith(existing.lastKey)
        ? existing.lastMatches
        : entries;
    for (let i = 0; i < source.length; i += 1) {
      const entry = source[i];
      if (scorePreparedFields(tokens, firstChars, lastChars, entry.fields)) {
        scored.push({
          item: entry.item,
          tier: tokenFieldScore.tier,
          offset: tokenFieldScore.offset,
          spread: tokenFieldScore.spread,
        });
        matches.push(entry);
      }
    }
  } else {
    entries = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const preparedFields = lowercaseFields(fields(item));
      const entry: PreparedEntry<T> = { item, fields: preparedFields };
      entries.push(entry);
      if (scorePreparedFields(tokens, firstChars, lastChars, preparedFields)) {
        scored.push({
          item,
          tier: tokenFieldScore.tier,
          offset: tokenFieldScore.offset,
          spread: tokenFieldScore.spread,
        });
        matches.push(entry);
      }
    }
  }

  let ranked: T[];
  if (scored.length === 0) {
    ranked = [];
  } else if (scored.length === 1) {
    ranked = [scored[0].item];
  } else {
    scored.sort(compareScoredItems);
    ranked = [];
    for (let i = 0; i < scored.length; i += 1) {
      ranked.push(scored[i].item);
    }
  }

  if (existing) {
    existing.lastKey = key;
    existing.lastMatches = matches;
    existing.lastRanked = ranked;
  } else {
    setCache(items, fields, {
      length: items.length,
      entries,
      lastKey: key,
      lastMatches: matches,
      lastRanked: ranked,
    });
  }

  return ranked;
}
