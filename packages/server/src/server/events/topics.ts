import { EVENT_TOPIC_MAX_BYTES } from "@getpaseo/protocol/events";

export const MAX_TOPIC_LENGTH = EVENT_TOPIC_MAX_BYTES;
export const MAX_TOPIC_SEGMENTS = 16;

const NORMAL_SEGMENT_RE = /^[a-z0-9_-]+$/;

export class InvalidEventTopicError extends Error {
  readonly code = "invalid_topic" as const;

  constructor(message: string) {
    super(message);
    this.name = "InvalidEventTopicError";
  }
}

export class InvalidEventPatternError extends Error {
  readonly code = "invalid_pattern" as const;

  constructor(message: string) {
    super(message);
    this.name = "InvalidEventPatternError";
  }
}

/**
 * Validates a concrete public pub/sub topic: lowercase ASCII dot-segments with 1..16 segments.
 * Private unicast RPC channels never travel through the public pub/sub router.
 */
export function validateEventTopic(topic: string): string[] {
  if (
    typeof topic !== "string" ||
    topic.length === 0 ||
    Buffer.byteLength(topic) > MAX_TOPIC_LENGTH
  ) {
    throw new InvalidEventTopicError(
      `Event topic must be a non-empty string up to ${MAX_TOPIC_LENGTH} bytes`,
    );
  }
  const segments = topic.split(".");
  if (segments.length > MAX_TOPIC_SEGMENTS) {
    throw new InvalidEventTopicError(
      `Event topic "${topic}" must have between 1 and ${MAX_TOPIC_SEGMENTS} dot-separated segments`,
    );
  }
  for (const segment of segments) {
    if (!NORMAL_SEGMENT_RE.test(segment)) {
      throw new InvalidEventTopicError(
        `Invalid segment "${segment}" in event topic "${topic}" (expected lowercase ASCII a-z, 0-9, _, -)`,
      );
    }
  }
  return segments;
}

export interface CompiledEventPattern {
  readonly raw: string;
  readonly normalized: string;
  readonly segments: readonly string[];
  readonly isExact: boolean;
  readonly hasTrailingSubtree: boolean;
}

/**
 * Validates and compiles a NATS-style topic subscription pattern:
 * - Exact dot-segments (lowercase ASCII)
 * - `*` matches exactly one segment.
 * - A final `>` matches one or more remaining segments.
 */
export function compileEventPattern(pattern: string): CompiledEventPattern {
  if (
    typeof pattern !== "string" ||
    pattern.length === 0 ||
    Buffer.byteLength(pattern) > MAX_TOPIC_LENGTH
  ) {
    throw new InvalidEventPatternError(
      `Event pattern must be a non-empty string up to ${MAX_TOPIC_LENGTH} bytes`,
    );
  }
  const rawSegments = pattern.split(".");
  if (rawSegments.length > MAX_TOPIC_SEGMENTS) {
    throw new InvalidEventPatternError(
      `Event pattern "${pattern}" must have between 1 and ${MAX_TOPIC_SEGMENTS} dot-separated segments`,
    );
  }
  const segments: string[] = [];
  let hasWildcard = false;
  let hasTrailingSubtree = false;

  for (let index = 0; index < rawSegments.length; index++) {
    const seg = rawSegments[index];
    const isLast = index === rawSegments.length - 1;

    if (seg === ">") {
      if (!isLast) {
        throw new InvalidEventPatternError(
          `Subtree wildcard "${seg}" is only allowed as the final segment in "${pattern}"`,
        );
      }
      segments.push(">");
      hasWildcard = true;
      hasTrailingSubtree = true;
      continue;
    }

    if (seg === "*") {
      hasWildcard = true;
      segments.push("*");
      continue;
    }

    if (!NORMAL_SEGMENT_RE.test(seg)) {
      throw new InvalidEventPatternError(
        `Invalid segment "${seg}" in event pattern "${pattern}"`,
      );
    }
    segments.push(seg);
  }

  return {
    raw: pattern,
    normalized: segments.join("."),
    segments,
    isExact: !hasWildcard,
    hasTrailingSubtree,
  };
}

/** Matches a pre-split topic against a compiled pattern. */
export function matchesCompiledPattern(
  pattern: CompiledEventPattern,
  topic: string,
  topicSegments?: readonly string[],
): boolean {
  if (pattern.isExact) {
    return pattern.raw === topic;
  }
  const parts = topicSegments ?? topic.split(".");
  const pSegs = pattern.segments;
  const pLen = pSegs.length;

  for (let i = 0; i < pLen; i++) {
    const p = pSegs[i];
    if (p === ">") {
      return parts.length > i;
    }
    if (i >= parts.length) {
      return false;
    }
    if (p !== "*" && p !== parts[i]) {
      return false;
    }
  }
  return parts.length === pLen;
}

export function matchesEventPattern(pattern: string, topic: string): boolean {
  return matchesCompiledPattern(compileEventPattern(pattern), topic);
}

interface TrieNode<T> {
  literal: Map<string, TrieNode<T>> | null;
  star: TrieNode<T> | null;
  subtree: Set<T> | null;
  terminal: Set<T> | null;
}

function createTrieNode<T>(): TrieNode<T> {
  return {
    literal: null,
    star: null,
    subtree: null,
    terminal: null,
  };
}

function isTrieNodeEmpty<T>(node: TrieNode<T>): boolean {
  return (
    (node.literal === null || node.literal.size === 0) &&
    node.star === null &&
    (node.subtree === null || node.subtree.size === 0) &&
    (node.terminal === null || node.terminal.size === 0)
  );
}

/**
 * High-performance NATS-style routing index combining an O(1) exact topic map with a
 * bounded-depth segment trie for wildcard patterns (`*`, `>`).
 */
export class TopicSubscriptionIndex<T> {
  private readonly exact = new Map<string, Set<T>>();
  private readonly root: TrieNode<T> = createTrieNode<T>();
  private exactBindingCount = 0;
  private wildcardBindingCount = 0;

  get isEmpty(): boolean {
    return this.exactBindingCount === 0 && this.wildcardBindingCount === 0;
  }

  get hasWildcards(): boolean {
    return this.wildcardBindingCount > 0;
  }

  add(pattern: CompiledEventPattern, subscriber: T): void {
    if (pattern.isExact) {
      let bucket = this.exact.get(pattern.raw);
      if (!bucket) {
        bucket = new Set<T>();
        this.exact.set(pattern.raw, bucket);
      }
      if (!bucket.has(subscriber)) {
        bucket.add(subscriber);
        this.exactBindingCount++;
      }
      return;
    }

    let node = this.root;
    for (const seg of pattern.segments) {
      if (seg === ">") {
        if (!node.subtree) node.subtree = new Set<T>();
        if (!node.subtree.has(subscriber)) {
          node.subtree.add(subscriber);
          this.wildcardBindingCount++;
        }
        return;
      }
      if (seg === "*") {
        if (!node.star) node.star = createTrieNode<T>();
        node = node.star;
      } else {
        if (!node.literal) node.literal = new Map();
        let next = node.literal.get(seg);
        if (!next) {
          next = createTrieNode<T>();
          node.literal.set(seg, next);
        }
        node = next;
      }
    }
    if (!node.terminal) node.terminal = new Set<T>();
    if (!node.terminal.has(subscriber)) {
      node.terminal.add(subscriber);
      this.wildcardBindingCount++;
    }
  }

  remove(pattern: CompiledEventPattern, subscriber: T): void {
    if (pattern.isExact) {
      const bucket = this.exact.get(pattern.raw);
      if (bucket && bucket.delete(subscriber)) {
        this.exactBindingCount--;
        if (bucket.size === 0) this.exact.delete(pattern.raw);
      }
      return;
    }
    this.removeFromTrie(this.root, pattern.segments, 0, subscriber);
  }

  private removeFromTrie(
    node: TrieNode<T>,
    segments: readonly string[],
    depth: number,
    subscriber: T,
  ): void {
    if (depth === segments.length) {
      if (node.terminal && node.terminal.delete(subscriber)) {
        this.wildcardBindingCount--;
        if (node.terminal.size === 0) node.terminal = null;
      }
      return;
    }
    const seg = segments[depth];
    if (seg === ">") {
      if (node.subtree && node.subtree.delete(subscriber)) {
        this.wildcardBindingCount--;
        if (node.subtree.size === 0) node.subtree = null;
      }
      return;
    }
    if (seg === "*") {
      if (!node.star) return;
      this.removeFromTrie(node.star, segments, depth + 1, subscriber);
      if (isTrieNodeEmpty(node.star)) node.star = null;
      return;
    }
    const child = node.literal?.get(seg);
    if (!child) return;
    this.removeFromTrie(child, segments, depth + 1, subscriber);
    if (isTrieNodeEmpty(child)) {
      node.literal!.delete(seg);
      if (node.literal!.size === 0) node.literal = null;
    }
  }

  matchInto(topic: string, segments: readonly string[], out: Set<T>): void {
    if (this.exactBindingCount > 0) {
      const exactBucket = this.exact.get(topic);
      if (exactBucket) {
        for (const sub of exactBucket) out.add(sub);
      }
    }
    if (this.wildcardBindingCount > 0) {
      this.walkTrie(this.root, segments, 0, out);
    }
  }

  countMatches(topic: string, segments?: readonly string[]): number {
    if (this.isEmpty) return 0;
    const matched = new Set<T>();
    this.matchInto(topic, segments ?? topic.split("."), matched);
    return matched.size;
  }

  private walkTrie(
    node: TrieNode<T>,
    segments: readonly string[],
    depth: number,
    out: Set<T>,
  ): void {
    if (node.subtree && depth < segments.length) {
      for (const sub of node.subtree) out.add(sub);
    }
    if (depth === segments.length) {
      if (node.terminal) {
        for (const sub of node.terminal) out.add(sub);
      }
      return;
    }
    const seg = segments[depth];
    const lit = node.literal?.get(seg);
    if (lit) this.walkTrie(lit, segments, depth + 1, out);
    if (node.star) this.walkTrie(node.star, segments, depth + 1, out);
  }
}
