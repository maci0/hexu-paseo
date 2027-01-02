#!/usr/bin/env node
// Fast, zero-dependency documentation integrity & hygiene validator for `hexu-paseo`.
// Checks local Markdown links & GitHub-slug / HTML anchors, local developer host
// path leaks, and fragile `#L` line-number links across standing repo docs.

import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const PASEO_ROOT = fileURLToPath(new URL("../", import.meta.url));

const EXCLUDED_DIRS = new Set(["node_modules", "target", "dist", ".git"]);
const ROOT_DOC_FILES = Object.freeze(["README.md", "CONTRIBUTING.md"]);
const DOC_SCOPE_GLOBS = Object.freeze([
  "README.md",
  "CONTRIBUTING.md",
  "docs/**/*.md",
  "plugins/**/*.md",
]);

// Construct user-home path regex dynamically so this script contains zero hardcoded
// local developer host path literals.
const HOME_DIR_PREFIXES = ["home", "Users"];
const LOCAL_PATH_RE = new RegExp(
  `(?:^|[\\s"'` +
    "`" +
    `(\\[=:;,]|file:\\/\\/)((\\/(?:${HOME_DIR_PREFIXES.join("|")})\\/(<[^\\s/>]+>|[^\\s/"'` +
    "`" +
    `)\\]>:;,#]+)))`,
  "g",
);

const SYNTHETIC_PLACEHOLDER_PATTERNS = Object.freeze([
  /^<[a-z0-9._-]+>$/i,
  /^\{[a-z0-9._-]+\}$/i,
  /^\$(?:[A-Z_][A-Z0-9_]*|\{[A-Z_][A-Z0-9_]*\})$/,
]);
const WELL_KNOWN_SYNTHETIC_USERS = new Set(["alice", "bob"]);
const EXPLICIT_SYNTHETIC_MARKER_RE =
  /docs-check:\s*allow-synthetic-path|\bsynthetic(?:[-_\s]+(?:path|example|user))?\b/i;

const EXTERNAL_SCHEME_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const LINE_NUMBER_FRAGMENT_RE = /^L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/;
const REFERENCE_LINK_RE =
  /^ {0,3}\[(?!\^)([^\]\n]+)\]:[ \t]*(?:<([^<>\n]*)>|([^\s<>]+))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*$/gm;
const HTML_ANCHOR_RE =
  /<(?:a|[a-z][a-z0-9-]*)\b[^>]*?\b(?:id|name)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
const ATX_HEADING_RE = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;

const USAGE = [
  "Usage: node scripts/check-paseo-docs.mjs [options]",
  "",
  "Validate documentation links, anchors, path hygiene, and line-number links",
  "across the hexu-paseo repository.",
  "",
  "Scope:",
  ...DOC_SCOPE_GLOBS.map((glob) => `  - ${glob}`),
  "  (excludes node_modules/, target/, dist/, .git/)",
  "",
  "Checks:",
  '  1. Local Markdown link & anchor resolution (GitHub heading slugs + <a id="..."> / id / name)',
  "  2. Zero local developer host path leaks (fail closed; allows synthetic placeholders)",
  "  3. Zero #L line-number links in standing docs (e.g. file.ts#L12, file.md#L10-L20)",
  "",
  "Options:",
  "  --json                 Emit structured JSON report to stdout",
  "  --self-test            Run built-in offline self-tests using temporary directories",
  "  -h, --help             Show this help message and exit",
].join("\n");

function toPosixRelative(rootDir, absPath) {
  return relative(rootDir, absPath).split(sep).join("/");
}

function isRegularFile(absPath) {
  try {
    return lstatSync(absPath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(absPath) {
  try {
    return lstatSync(absPath).isDirectory();
  } catch {
    return false;
  }
}

function walkMarkdownTree(dirAbs, predicate, out) {
  if (!isDirectory(dirAbs)) return;
  let entries;
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      walkMarkdownTree(join(dirAbs, entry.name), predicate, out);
    } else if (entry.isFile() && predicate(entry.name)) {
      out.push(join(dirAbs, entry.name));
    }
  }
}

export function discoverDocFiles(rootDir = PASEO_ROOT) {
  const discovered = [];
  for (const name of ROOT_DOC_FILES) {
    const abs = join(rootDir, name);
    if (isRegularFile(abs)) discovered.push(abs);
  }
  walkMarkdownTree(join(rootDir, "docs"), (name) => name.endsWith(".md"), discovered);
  walkMarkdownTree(join(rootDir, "plugins"), (name) => name.endsWith(".md"), discovered);

  const unique = [...new Set(discovered)];
  unique.sort((a, b) => {
    const ra = toPosixRelative(rootDir, a);
    const rb = toPosixRelative(rootDir, b);
    return ra < rb ? -1 : ra > rb ? 1 : 0;
  });
  return unique;
}

function buildLineOffsets(text) {
  const offsets = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) offsets.push(i + 1);
  }
  return offsets;
}

function lineNumberAt(lineOffsets, index) {
  let lo = 0;
  let hi = lineOffsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineOffsets[mid] <= index) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return hi + 1;
}

function maskFencedCodeBlocks(content) {
  const lines = content.split(/\r?\n/);
  let activeFenceChar = "";
  let activeFenceLen = 0;

  return lines
    .map((line) => {
      if (activeFenceChar) {
        const closeMatch = line.match(/^[ \t>]*([`~]{3,})[ \t]*$/);
        if (
          closeMatch &&
          closeMatch[1][0] === activeFenceChar &&
          closeMatch[1].length >= activeFenceLen
        ) {
          activeFenceChar = "";
          activeFenceLen = 0;
        }
        return "";
      }

      const openMatch = line.match(/^[ \t>]*(`{3,}|~{3,})(.*)$/);
      if (openMatch) {
        const fence = openMatch[1];
        const rest = openMatch[2];
        // Backtick info strings cannot contain backticks (otherwise it's an inline code span).
        if (!(fence[0] === "`" && rest.includes("`"))) {
          activeFenceChar = fence[0];
          activeFenceLen = fence.length;
          return "";
        }
      }
      return line;
    })
    .join("\n");
}

function maskInlineCodeSpans(text) {
  if (!text.includes("`")) return text;
  const parts = [];
  let last = 0;
  let i = 0;
  const len = text.length;

  while (i < len) {
    const tickIdx = text.indexOf("`", i);
    if (tickIdx === -1) break;
    i = tickIdx;
    let openLen = 0;
    while (i + openLen < len && text.charCodeAt(i + openLen) === 96) {
      openLen++;
    }
    let j = i + openLen;
    let closeEnd = -1;
    while (j < len) {
      if (text.charCodeAt(j) === 10 && j + 1 < len && text.charCodeAt(j + 1) === 10) {
        break;
      }
      if (text.charCodeAt(j) === 96) {
        let closeLen = 0;
        while (j + closeLen < len && text.charCodeAt(j + closeLen) === 96) {
          closeLen++;
        }
        if (closeLen === openLen) {
          closeEnd = j + closeLen;
          break;
        }
        j += closeLen;
        continue;
      }
      j++;
    }
    if (closeEnd !== -1) {
      if (i > last) parts.push(text.slice(last, i));
      parts.push(text.slice(i, closeEnd).replace(/[^\n]/g, " "));
      last = closeEnd;
      i = closeEnd;
      continue;
    }
    i += openLen;
  }

  if (last === 0) return text;
  if (last < len) parts.push(text.slice(last));
  return parts.join("");
}

function maskHtmlComments(text) {
  return text.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, " "));
}

function isEscaped(text, index) {
  let backslashes = 0;
  let pos = index - 1;
  while (pos >= 0 && text.charCodeAt(pos) === 92 /* \ */) {
    backslashes++;
    pos--;
  }
  return (backslashes & 1) === 1;
}

function hasMatchingOpenBracket(text, closeIdx) {
  let depth = 0;
  for (let i = closeIdx - 1; i >= 0; i--) {
    const ch = text.charCodeAt(i);
    if (ch === 10 && i > 0 && text.charCodeAt(i - 1) === 10) {
      return false;
    }
    if (ch === 93 /* ] */ && !isEscaped(text, i)) {
      depth++;
    } else if (ch === 91 /* [ */ && !isEscaped(text, i)) {
      if (depth === 0) return true;
      depth--;
    }
  }
  return false;
}

function parseLinkDestination(text, openParenIdx) {
  const len = text.length;
  let i = openParenIdx + 1;

  while (i < len && (text[i] === " " || text[i] === "\t")) i++;
  if (i >= len) return null;
  if (text[i] === ")") return { raw: "", end: i + 1 };

  let raw = "";
  if (text[i] === "<") {
    i++;
    const start = i;
    while (i < len && text[i] !== ">" && text[i] !== "\n" && text[i] !== "<") {
      if (text[i] === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      i++;
    }
    if (i >= len || text[i] !== ">") return null;
    raw = text.slice(start, i);
    i++;
  } else {
    const start = i;
    let parenDepth = 0;
    while (i < len) {
      const ch = text[i];
      if (ch === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === "(") {
        parenDepth++;
        i++;
        continue;
      }
      if (ch === ")") {
        if (parenDepth === 0) break;
        parenDepth--;
        i++;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        break;
      }
      i++;
    }
    raw = text.slice(start, i);
  }

  while (i < len && (text[i] === " " || text[i] === "\t")) i++;
  if (i < len && text[i] === ")") {
    return { raw, end: i + 1 };
  }

  // Optional link title: "...", '...', or (...)
  if (i < len && (text[i] === '"' || text[i] === "'" || text[i] === "(")) {
    const closeQuote = text[i] === "(" ? ")" : text[i];
    i++;
    while (i < len && text[i] !== closeQuote && text[i] !== "\n") {
      if (text[i] === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      i++;
    }
    if (i >= len || text[i] !== closeQuote) return null;
    i++;
    while (i < len && (text[i] === " " || text[i] === "\t")) i++;
    if (i < len && text[i] === ")") {
      return { raw, end: i + 1 };
    }
  }

  return null;
}

function unescapeMarkdown(str) {
  return str.replace(/\\([!-/:-@[-`{-~])/g, "$1");
}

export function extractMarkdownLinks(content) {
  const prose = maskHtmlComments(maskInlineCodeSpans(maskFencedCodeBlocks(content)));
  const lineOffsets = buildLineOffsets(prose);
  const links = [];

  for (let i = 0; i < prose.length - 1; i++) {
    if (
      prose.charCodeAt(i) === 93 /* ] */ &&
      prose.charCodeAt(i + 1) === 40 /* ( */ &&
      !isEscaped(prose, i) &&
      hasMatchingOpenBracket(prose, i)
    ) {
      const parsed = parseLinkDestination(prose, i + 1);
      if (parsed && parsed.raw.length > 0) {
        links.push({
          href: unescapeMarkdown(parsed.raw.trim()),
          line: lineNumberAt(lineOffsets, i),
          index: i,
        });
      }
    }
  }

  for (const match of prose.matchAll(REFERENCE_LINK_RE)) {
    const raw = (match[2] ?? match[3] ?? "").trim();
    if (!raw) continue;
    links.push({
      href: unescapeMarkdown(raw),
      line: lineNumberAt(lineOffsets, match.index),
      index: match.index,
    });
  }

  links.sort((a, b) => a.index - b.index);
  return links;
}

function stripInlineFormattingFromHeading(heading) {
  // Preserve text inside inline code spans while stripping outer backticks and
  // avoiding emphasis stripping inside code identifiers.
  let out = "";
  let i = 0;
  let plainBuffer = "";

  const flushPlain = () => {
    if (!plainBuffer) return;
    let chunk = plainBuffer
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/<[^>]+>/g, "")
      .replace(/(\*\*|~~)([\s\S]+?)\1/g, "$2")
      .replace(/\*([^*]+)\*/g, "$1")
      .replace(/(?<![\p{L}\p{N}])__([^_]+)__(?![\p{L}\p{N}])/gu, "$1")
      .replace(/(?<![\p{L}\p{N}])_([^_]+)_(?![\p{L}\p{N}])/gu, "$1");
    chunk = unescapeMarkdown(chunk);
    out += chunk;
    plainBuffer = "";
  };

  while (i < heading.length) {
    if (heading.charCodeAt(i) === 96 /* ` */) {
      let openLen = 0;
      while (i + openLen < heading.length && heading.charCodeAt(i + openLen) === 96) {
        openLen++;
      }
      let j = i + openLen;
      let closeStart = -1;
      while (j < heading.length) {
        if (heading.charCodeAt(j) === 96) {
          let closeLen = 0;
          while (j + closeLen < heading.length && heading.charCodeAt(j + closeLen) === 96) {
            closeLen++;
          }
          if (closeLen === openLen) {
            closeStart = j;
            break;
          }
          j += closeLen;
          continue;
        }
        j++;
      }
      if (closeStart !== -1) {
        flushPlain();
        out += heading.slice(i + openLen, closeStart);
        i = closeStart + openLen;
        continue;
      }
    }
    plainBuffer += heading[i++];
  }
  flushPlain();
  return out;
}

export function githubHeadingSlug(heading) {
  const plain = stripInlineFormattingFromHeading(heading);
  return plain
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}_ -]/gu, "")
    .replaceAll(" ", "-");
}

export function extractDocumentAnchors(content) {
  const noFences = maskFencedCodeBlocks(content);
  const proseForHtml = maskHtmlComments(maskInlineCodeSpans(noFences));
  const noComments = maskHtmlComments(noFences);

  const exactAnchors = new Set();
  const headingCounts = new Map();

  // HTML anchors (<a id="...">, <a name="...">, <h2 id="...">, etc.) outside code/comments.
  for (const match of proseForHtml.matchAll(HTML_ANCHOR_RE)) {
    const id = (match[1] ?? match[2] ?? "").trim();
    if (id) exactAnchors.add(id);
  }

  // GitHub-slug headings from lines outside fenced code blocks and HTML comments.
  for (const line of noComments.split("\n")) {
    const headingMatch = line.match(ATX_HEADING_RE);
    if (!headingMatch) continue;
    const baseSlug = githubHeadingSlug(headingMatch[1]);
    const count = headingCounts.get(baseSlug) ?? 0;
    headingCounts.set(baseSlug, count + 1);
    const uniqueSlug = count === 0 ? baseSlug : `${baseSlug}-${count}`;
    exactAnchors.add(uniqueSlug);
  }

  return exactAnchors;
}

function isAllowedSyntheticUser(username, line, previousLine) {
  for (const pattern of SYNTHETIC_PLACEHOLDER_PATTERNS) {
    if (pattern.test(username)) return true;
  }
  if (WELL_KNOWN_SYNTHETIC_USERS.has(username.toLowerCase())) {
    if (
      EXPLICIT_SYNTHETIC_MARKER_RE.test(line) ||
      (previousLine && EXPLICIT_SYNTHETIC_MARKER_RE.test(previousLine))
    ) {
      return true;
    }
  }
  return false;
}

export function scanLocalPathLeaks(content, relFile) {
  const findings = [];
  const lines = content.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const prevLine = idx > 0 ? lines[idx - 1] : "";
    LOCAL_PATH_RE.lastIndex = 0;
    let match;
    while ((match = LOCAL_PATH_RE.exec(line)) !== null) {
      const matchedPath = match[1];
      const username = match[3];
      if (isAllowedSyntheticUser(username, line, prevLine)) continue;
      findings.push({
        check: "local-path-leak",
        file: relFile,
        line: idx + 1,
        target: matchedPath,
        message: `Local developer host path leak detected: ${matchedPath}`,
      });
    }
  }

  return findings;
}

export function checkPaseoDocs({ rootDir = PASEO_ROOT } = {}) {
  const startNs = process.hrtime.bigint();
  const absRoot = resolve(rootDir);
  const filesAbs = discoverDocFiles(absRoot);
  const relFiles = filesAbs.map((fileAbs) => toPosixRelative(absRoot, fileAbs));

  const anchorCache = new Map();
  const findings = [];
  const byCheck = {
    brokenLink: 0,
    brokenAnchor: 0,
    linkOutsideRoot: 0,
    invalidUri: 0,
    localPathLeak: 0,
    lineNumberLink: 0,
  };

  let linksChecked = 0;
  let localLinksChecked = 0;
  let externalLinksChecked = 0;
  let anchorsVerified = 0;

  const getAnchorsForFile = (targetAbs) => {
    let cached = anchorCache.get(targetAbs);
    if (!cached) {
      cached = extractDocumentAnchors(readFileSync(targetAbs, "utf8"));
      anchorCache.set(targetAbs, cached);
    }
    return cached;
  };

  for (let i = 0; i < filesAbs.length; i++) {
    const fileAbs = filesAbs[i];
    const relFile = relFiles[i];
    const content = readFileSync(fileAbs, "utf8");

    // Check 2: Local developer host path leaks (full file including code blocks).
    const leakFindings = scanLocalPathLeaks(content, relFile);
    if (leakFindings.length > 0) {
      byCheck.localPathLeak += leakFindings.length;
      findings.push(...leakFindings);
    }

    // Extract links outside fenced code blocks, inline code spans, and HTML comments.
    const links = extractMarkdownLinks(content);
    for (const { href, line } of links) {
      linksChecked++;
      const hashIdx = href.indexOf("#");
      const pathPart = hashIdx === -1 ? href : href.slice(0, hashIdx);
      const rawFragment = hashIdx === -1 ? "" : href.slice(hashIdx + 1);

      let decodedFragment = rawFragment;
      if (rawFragment) {
        try {
          decodedFragment = decodeURIComponent(rawFragment);
        } catch (err) {
          if (err instanceof URIError) {
            if (!EXTERNAL_SCHEME_RE.test(href)) {
              localLinksChecked++;
              byCheck.invalidUri++;
              findings.push({
                check: "invalid-uri",
                file: relFile,
                line,
                target: href,
                message: `Invalid URI encoding in link fragment: ${href}`,
              });
              continue;
            }
          } else {
            throw err;
          }
        }
      }

      // Check 3: Zero #L line-number links in standing docs (local and remote).
      const isLineNumberLink = Boolean(
        decodedFragment && LINE_NUMBER_FRAGMENT_RE.test(decodedFragment),
      );
      if (isLineNumberLink) {
        byCheck.lineNumberLink++;
        findings.push({
          check: "line-number-link",
          file: relFile,
          line,
          target: href,
          message: `Fragile #L line-number link is disallowed in standing docs: ${href}`,
        });
      }

      if (EXTERNAL_SCHEME_RE.test(href)) {
        externalLinksChecked++;
        continue;
      }

      // Check 1: Local Markdown link & anchor resolution.
      localLinksChecked++;
      const pathWithoutQuery = pathPart.split("?", 1)[0];
      let decodedPath;
      try {
        decodedPath = decodeURIComponent(pathWithoutQuery);
      } catch (err) {
        if (err instanceof URIError) {
          byCheck.invalidUri++;
          findings.push({
            check: "invalid-uri",
            file: relFile,
            line,
            target: href,
            message: `Invalid URI encoding in local link path: ${href}`,
          });
          continue;
        }
        throw err;
      }

      const destination = decodedPath ? resolve(dirname(fileAbs), decodedPath) : fileAbs;
      const relToRoot = relative(absRoot, destination);
      if (relToRoot === ".." || relToRoot.startsWith(`..${sep}`) || isAbsolute(relToRoot)) {
        byCheck.linkOutsideRoot++;
        findings.push({
          check: "link-outside-root",
          file: relFile,
          line,
          target: href,
          message: `Local link escapes repository root: ${href}`,
        });
        continue;
      }

      if (!existsSync(destination)) {
        byCheck.brokenLink++;
        findings.push({
          check: "broken-link",
          file: relFile,
          line,
          target: href,
          message: `Target path does not exist: ${href}`,
        });
        continue;
      }

      if (decodedFragment && !isLineNumberLink) {
        let anchorTarget = destination;
        if (isDirectory(destination)) {
          const readmeCandidate = join(destination, "README.md");
          if (isRegularFile(readmeCandidate)) {
            anchorTarget = readmeCandidate;
          }
        }
        if (anchorTarget.toLowerCase().endsWith(".md") && isRegularFile(anchorTarget)) {
          anchorsVerified++;
          const anchors = getAnchorsForFile(anchorTarget);
          if (!anchors.has(decodedFragment) && !anchors.has(decodedFragment.toLowerCase())) {
            byCheck.brokenAnchor++;
            findings.push({
              check: "broken-anchor",
              file: relFile,
              line,
              target: href,
              message: `Anchor #${decodedFragment} not found in ${toPosixRelative(absRoot, anchorTarget)}`,
            });
          }
        }
      }
    }
  }

  const durationMs = Math.round(Number(process.hrtime.bigint() - startNs) / 1e6);

  return {
    ok: findings.length === 0,
    mode: "check",
    durationMs,
    scope: DOC_SCOPE_GLOBS,
    counts: {
      filesScanned: filesAbs.length,
      linksChecked,
      localLinksChecked,
      externalLinksChecked,
      anchorsVerified,
      findings: findings.length,
      byCheck,
    },
    files: relFiles,
    findings,
  };
}

export function parseCliArgs(argv) {
  const options = {
    help: false,
    json: false,
    selfTest: false,
    error: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--self-test") {
      options.selfTest = true;
      continue;
    }
    options.error = `Unknown argument: ${arg}`;
    return options;
  }

  return options;
}

function writeFixtureTree(baseDir, tree) {
  for (const [relPath, content] of Object.entries(tree)) {
    const absPath = join(baseDir, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
}

export function runSelfTest() {
  const totalStartNs = process.hrtime.bigint();
  const cases = [];

  const runCase = (name, fn) => {
    const caseStartNs = process.hrtime.bigint();
    try {
      const result = fn();
      const durationMs = Math.round(Number(process.hrtime.bigint() - caseStartNs) / 1e6);
      if (result.ok) {
        cases.push({ name, status: "passed", durationMs });
      } else {
        cases.push({
          name,
          status: "failed",
          durationMs,
          detail: result.detail ?? "assertion failed",
        });
      }
    } catch (err) {
      const durationMs = Math.round(Number(process.hrtime.bigint() - caseStartNs) / 1e6);
      cases.push({
        name,
        status: "failed",
        durationMs,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const linuxHomePrefix = `/${"home"}/`;
  const macHomePrefix = `/${"Users"}/`;
  const tmpRoot = mkdtempSync(join(tmpdir(), "paseo-docs-check-"));

  try {
    runCase(
      "valid relative links, GitHub slugs, duplicate headings, HTML id/name anchors, and exclusions",
      () => {
        const dir = join(tmpRoot, "valid-repo");
        writeFixtureTree(dir, {
          "README.md": [
            "# Paseo Docs",
            "",
            "See [Guide](docs/guide.md#getting-started), [Dup](docs/guide.md#item-1),",
            "[Custom ID](docs/guide.md#custom-id), [Named Anchor](docs/guide.md#legacy-anchor),",
            "[Plugin README](plugins/alpha/README.md), [Plugin Notes](plugins/alpha/notes.md#details),",
            "[Contrib](CONTRIBUTING.md), and [Dir Anchor](docs/#docs-index).",
            "",
            "Badge: [![logo](docs/logo.svg)](docs/guide.md#code_api-v2)",
            "",
            "[ref-link]: docs/guide.md#getting-started",
            "",
            `Synthetic placeholders: \`${linuxHomePrefix}<user>/.paseo\`, \`${macHomePrefix}<home>/app\`, \`${linuxHomePrefix}$USER/bin\`, \`${linuxHomePrefix}\${USER}/bin\`, \`${linuxHomePrefix}{user}/cfg\`.`,
            "<!-- docs-check: allow-synthetic-path -->",
            `Example path: \`${linuxHomePrefix}alice/workspace\``,
            `URL path not a host path: https://example.com${linuxHomePrefix}docs`,
          ].join("\n"),
          "CONTRIBUTING.md": "# Contributing\n\nBack to [README](README.md#paseo-docs).\n",
          "docs/README.md": "# Docs Index\n",
          "docs/logo.svg": "<svg></svg>\n",
          "docs/guide.md": [
            "# Guide",
            "",
            "## Getting Started",
            "",
            "## Item",
            "",
            "## Item",
            "",
            "## `code_api` v2",
            "",
            '<a id="custom-id"></a>',
            '<a name="legacy-anchor"></a>',
            "Custom section.",
            "",
            "See [same file](#getting-started) and [L1 cache](#l1-cache).",
            "",
            "## L1 Cache",
          ].join("\n"),
          "plugins/alpha/README.md": "# Alpha Plugin\n\nSee [root](../../README.md).\n",
          "plugins/alpha/notes.md": "# Alpha Notes\n\n## Details\n\nSee [README](README.md).\n",
          "docs/target/ignored.md": "[broken-in-target](missing.md)\n",
          "docs/node_modules/pkg/README.md": "[broken-in-nm](missing.md)\n",
          "docs/dist/ignored.md": "[broken-in-dist](missing.md)\n",
          "docs/.git/ignored.md": "[broken-in-git](missing.md)\n",
          "plugins/alpha/dist/ignored.md": "[broken-in-plugin-dist](missing.md)\n",
          "plugins/alpha/node_modules/dep/README.md": "[broken-in-plugin-nm](missing.md)\n",
        });

        const report = checkPaseoDocs({ rootDir: dir });
        const ok =
          report.ok &&
          report.counts.filesScanned === 6 &&
          report.counts.findings === 0 &&
          report.counts.anchorsVerified >= 10;
        return ok ? { ok: true } : { ok: false, detail: JSON.stringify(report) };
      },
    );

    runCase("detects broken local file links and repo-root escape", () => {
      const dir = join(tmpRoot, "broken-file");
      writeFixtureTree(dir, {
        "README.md": "# Broken\n\nSee [missing](docs/nope.md) and [outside](../escape.md).\n",
      });
      const report = checkPaseoDocs({ rootDir: dir });
      const checks = report.findings.map((f) => f.check).sort();
      const ok =
        !report.ok &&
        report.counts.byCheck.brokenLink === 1 &&
        report.counts.byCheck.linkOutsideRoot === 1 &&
        checks.join(",") === "broken-link,link-outside-root";
      return ok ? { ok: true } : { ok: false, detail: JSON.stringify(report) };
    });

    runCase("detects broken #anchor links (same-file and cross-file)", () => {
      const dir = join(tmpRoot, "broken-anchor");
      writeFixtureTree(dir, {
        "README.md": "# Root\n\nSee [bad local](#missing-sec) and [bad cross](docs/a.md#nope).\n",
        "docs/a.md": "# Real Heading\n",
      });
      const report = checkPaseoDocs({ rootDir: dir });
      const ok =
        !report.ok &&
        report.counts.byCheck.brokenAnchor === 2 &&
        report.findings.every((f) => f.check === "broken-anchor");
      return ok ? { ok: true } : { ok: false, detail: JSON.stringify(report) };
    });

    runCase(
      "ignores links, anchors, and #L references inside fenced code blocks, inline code spans, and HTML comments",
      () => {
        const dir = join(tmpRoot, "code-ignore");
        writeFixtureTree(dir, {
          "README.md": [
            "# Code Ignore",
            "",
            "Inline code `[broken](missing.md)` and ``[line](src/lib.ts#L12)`` and ```[triple](nope.md#bad)```.",
            "",
            "```markdown",
            "[fenced-broken](does-not-exist.md)",
            "[fenced-anchor](README.md#missing-anchor)",
            "[fenced-line](src/main.ts#L42-L50)",
            "```",
            "",
            "~~~md",
            "[tilde-broken](nope.md#L9)",
            "~~~",
            "",
            "<!-- [commented-broken](missing.md#L10) -->",
          ].join("\n"),
        });
        const report = checkPaseoDocs({ rootDir: dir });
        const ok = report.ok && report.counts.linksChecked === 0 && report.counts.findings === 0;
        return ok ? { ok: true } : { ok: false, detail: JSON.stringify(report) };
      },
    );

    runCase(
      "detects local developer host path leaks and fails closed on unmarked example users",
      () => {
        const dir = join(tmpRoot, "path-leaks");
        writeFixtureTree(dir, {
          "README.md": [
            "# Path Leaks",
            "",
            `Linux leak: ${linuxHomePrefix}jdoe/projects/paseo`,
            `macOS leak: ${macHomePrefix}sarah/dev/paseo`,
            `Unmarked alice leak: ${linuxHomePrefix}alice/repo`,
            "```sh",
            `cd ${linuxHomePrefix}devuser/paseo`,
            "```",
            `File URI leak: file://${macHomePrefix}bob/secret.txt`,
            "",
            `Allowed placeholder: ${linuxHomePrefix}<user>/.config/paseo`,
            `Allowed synthetic marked: ${macHomePrefix}bob/repo <!-- synthetic -->`,
          ].join("\n"),
        });
        const report = checkPaseoDocs({ rootDir: dir });
        const ok =
          !report.ok &&
          report.counts.byCheck.localPathLeak === 5 &&
          report.findings.every((f) => f.check === "local-path-leak");
        return ok ? { ok: true } : { ok: false, detail: JSON.stringify(report) };
      },
    );

    runCase("detects #L line-number links on local and remote targets", () => {
      const dir = join(tmpRoot, "line-links");
      writeFixtureTree(dir, {
        "README.md": [
          "# Line Links",
          "",
          "See [ts line](src/main.ts#L12), [md range](docs/spec.md#L10-L20),",
          "and [remote](https://github.com/getpaseo/paseo/blob/main/README.md#L5-L9).",
        ].join("\n"),
        "src/main.ts": "export const ok = true;\n",
        "docs/spec.md": "# Spec\n",
      });
      const report = checkPaseoDocs({ rootDir: dir });
      const ok =
        !report.ok &&
        report.counts.byCheck.lineNumberLink === 3 &&
        report.counts.byCheck.brokenAnchor === 0 &&
        report.findings.every((f) => f.check === "line-number-link");
      return ok ? { ok: true } : { ok: false, detail: JSON.stringify(report) };
    });

    runCase("fails closed on unknown CLI flags (exit 2) and exits 0 on --help", () => {
      const badRun = spawnSync(process.execPath, [SCRIPT_PATH, "--unknown-flag-xyz"], {
        encoding: "utf8",
      });
      const badJsonRun = spawnSync(
        process.execPath,
        [SCRIPT_PATH, "--json", "--unknown-flag-xyz"],
        { encoding: "utf8" },
      );
      const helpRun = spawnSync(process.execPath, [SCRIPT_PATH, "--help"], {
        encoding: "utf8",
      });
      let badJsonParsed = null;
      try {
        badJsonParsed = JSON.parse(badJsonRun.stdout);
      } catch {
        badJsonParsed = null;
      }
      const ok =
        badRun.status === 2 &&
        /Unknown argument/.test(badRun.stderr) &&
        badJsonRun.status === 2 &&
        badJsonParsed?.ok === false &&
        helpRun.status === 0 &&
        helpRun.stdout.includes("Usage: node scripts/check-paseo-docs.mjs");
      return ok
        ? { ok: true }
        : {
            ok: false,
            detail: JSON.stringify({
              badStatus: badRun.status,
              badStderr: badRun.stderr,
              badJsonStatus: badJsonRun.status,
              badJsonStdout: badJsonRun.stdout,
              helpStatus: helpRun.status,
            }),
          };
    });

    runCase("zero external dependencies and zero hardcoded user-home paths in script source", () => {
      const source = readFileSync(SCRIPT_PATH, "utf8");
      const externalImports = [...source.matchAll(/^\s*import\s+[\s\S]*?from\s+["']([^"']+)["']/gm)]
        .map((m) => m[1])
        .filter((spec) => !spec.startsWith("node:"));
      const matchedPrefixes = [linuxHomePrefix, macHomePrefix].filter((prefix) =>
        source.includes(prefix),
      );
      const ok = externalImports.length === 0 && matchedPrefixes.length === 0;
      return ok
        ? { ok: true }
        : { ok: false, detail: JSON.stringify({ externalImports, matchedPrefixes }) };
    });
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }

  const durationMs = Math.round(Number(process.hrtime.bigint() - totalStartNs) / 1e6);
  const passed = cases.filter((c) => c.status === "passed").length;
  const failed = cases.filter((c) => c.status === "failed").length;

  return {
    ok: failed === 0,
    mode: "self-test",
    durationMs,
    total: cases.length,
    passed,
    failed,
    cases,
  };
}

function printHumanReport(report, { log, error }) {
  for (const finding of report.findings) {
    error(`FAIL [${finding.check}] ${finding.file}:${finding.line}: ${finding.message}`);
  }
  const { filesScanned, linksChecked, localLinksChecked, anchorsVerified, findings } =
    report.counts;
  if (report.ok) {
    log(
      `Paseo docs check passed: ${filesScanned} files scanned, ${linksChecked} links checked (${localLinksChecked} local, ${anchorsVerified} anchors verified), 0 findings (${report.durationMs}ms).`,
    );
  } else {
    error(
      `Paseo docs check failed: ${findings} finding(s) across ${filesScanned} files (${linksChecked} links checked, ${anchorsVerified} anchors verified, ${report.durationMs}ms).`,
    );
  }
}

export function main(
  argv = process.argv.slice(2),
  { rootDir = PASEO_ROOT, log = console.log, error = console.error } = {},
) {
  const options = parseCliArgs(argv);

  if (options.help) {
    log(USAGE);
    return 0;
  }

  if (options.error) {
    if (options.json) {
      log(JSON.stringify({ ok: false, error: options.error }, null, 2));
    } else {
      error(`Error: ${options.error}`);
      error("Run with --help for usage.");
    }
    return 2;
  }

  if (options.selfTest) {
    const selfTestReport = runSelfTest();
    if (options.json) {
      log(JSON.stringify(selfTestReport, null, 2));
    } else {
      for (const tc of selfTestReport.cases) {
        if (tc.status === "failed") {
          error(`FAIL [self-test] ${tc.name}: ${tc.detail}`);
        }
      }
      if (selfTestReport.ok) {
        log(
          `Self-test passed (${selfTestReport.passed}/${selfTestReport.total} cases, ${selfTestReport.durationMs}ms).`,
        );
      } else {
        error(
          `Self-test failed (${selfTestReport.passed}/${selfTestReport.total} passed, ${selfTestReport.failed} failed, ${selfTestReport.durationMs}ms).`,
        );
      }
    }
    return selfTestReport.ok ? 0 : 1;
  }

  const report = checkPaseoDocs({ rootDir });
  if (options.json) {
    log(JSON.stringify(report, null, 2));
  } else {
    printHumanReport(report, { log, error });
  }
  return report.ok ? 0 : 1;
}

let isEntrypoint = false;
if (process.argv[1] !== undefined) {
  try {
    isEntrypoint =
      realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    isEntrypoint = resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
  }
}

if (isEntrypoint) {
  const exitCode = main();
  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }
}
