#!/usr/bin/env node
// Zero-dependency validator for Paseo plugin manifests across `plugins/*` and
// `plugin-examples/*`, aligned with `packages/server/src/server/plugins/manifest.ts`
// and `hexu-core/docs/schemas/plugin-manifest.v1.schema.json`.

import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const PASEO_MANIFEST = "paseo-plugin.json";
const HEXU_MANIFEST = "hexu-plugin.json";
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_MEDIA_BYTES = 12 * 1024 * 1024;
const MAX_PLUGIN_ID_BYTES = 128;
const RESERVED_PLUGIN_ID = "paseo";

const PLUGIN_ID_RE = /^[a-z][a-z0-9-]*$/;
const PERMISSION_SCOPE_RE = /^[a-z][a-z0-9._:-]*$/;
const ACTION_NAME_RE = /^[a-z][a-zA-Z0-9_.-]*$/;
const ROUTE_RE = /^(GET|POST|PUT|PATCH|DELETE) \/[^\s\u0000-\u001F\u007F]*$/;
const MEDIA_EXT_RE = /\.(?:png|jpe?g|webp|gif|mp4|webm)$/i;
const PNG_EXT_RE = /\.png$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const LOCALE_TAG_RE = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|[0-9]{3}))?$/;

const SEMVER_NUM_RE = /^(?:0|[1-9]\d*)$/;
const SEMVER_WILDCARD_RE = /^(?:x|X|\*)$/;
const SEMVER_PRERELEASE_ID_RE = /^(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)$/;
const SEMVER_BUILD_ID_RE = /^[0-9a-zA-Z-]+$/;
const SEMVER_STANDALONE_OP_RE = /^(?:<=|>=|<|>|=|\^|~>|~)$/;
const SEMVER_LEADING_OP_RE = /^(<=|>=|<|>|=|\^|~>|~)?(.*)$/;

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const IGNORED_DIR_NAMES = new Set(["node_modules", "dist", "target"]);

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "$schema",
  "id",
  "name",
  "version",
  "description",
  "license",
  "repository",
  "bundleVersion",
  "experimental",
  "icon",
  "requirements",
  "media",
  "translations",
  "permissions",
  "capabilities",
  "managerSummary",
  "managerActions",
  "wasm",
  "build",
]);

const ALLOWED_REQUIREMENT_KEYS = new Set(["paseo", "app", "hexu"]);
const ALLOWED_TRANSLATION_KEYS = new Set(["name", "description", "media"]);
const ALLOWED_ACTION_KEYS = new Set([
  "title",
  "description",
  "effect",
  "hidden",
  "rpc",
  "route",
  "input",
]);
const ALLOWED_WASM_KEYS = new Set(["abi", "ui", "server"]);
const ALLOWED_SUMMARY_KEYS = new Set(["id", "description"]);
const ALLOWED_REPO_KEYS = new Set(["type", "url", "directory"]);
const ALLOWED_EFFECTS = new Set(["read", "change"]);
const VALID_SCHEMA_TYPES = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "array",
  "object",
  "null",
]);

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PASEO_ROOT = resolve(SCRIPT_DIR, "..");

const compareStrings = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function toPosixRelative(rootDir, targetPath) {
  return relative(rootDir, targetPath).split(sep).join("/");
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyTrimmedString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isControlFreeNonEmptyString(value) {
  return isNonEmptyTrimmedString(value) && !CONTROL_CHAR_RE.test(value);
}

export function isSafeRelativePath(value) {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value !== value.trim()) return false;
  if (value.startsWith("/") || value.endsWith("/")) return false;
  if (/[\\:?#]/.test(value) || CONTROL_CHAR_RE.test(value)) return false;
  for (const part of value.split("/")) {
    if (part === "" || part === "." || part === "..") return false;
  }
  return true;
}

function isValidHttpsUrl(value) {
  if (typeof value !== "string" || !value.startsWith("https://")) return false;
  if (/[\s\u0000-\u001F\u007F]/.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export function isValidTranslationLocale(locale) {
  if (typeof locale !== "string" || FORBIDDEN_PROTO_KEYS.has(locale)) return false;
  if (locale.length < 2 || locale.length > 35) return false;
  if (!LOCALE_TAG_RE.test(locale)) return false;
  const baseTag = locale.split("-")[0].toLowerCase();
  if (baseTag === "en") return false;
  try {
    return Intl.getCanonicalLocales(locale)[0] === locale;
  } catch {
    return false;
  }
}

function isValidPartialSemver(raw) {
  if (typeof raw !== "string" || raw.length === 0) return false;
  const body = raw[0] === "v" || raw[0] === "V" ? raw.slice(1) : raw;
  if (body.length === 0) return false;

  let mainPart = body;
  let prerelease = null;
  let build = null;

  const plusIdx = mainPart.indexOf("+");
  if (plusIdx !== -1) {
    build = mainPart.slice(plusIdx + 1);
    mainPart = mainPart.slice(0, plusIdx);
    if (build.length === 0) return false;
    for (const part of build.split(".")) {
      if (!SEMVER_BUILD_ID_RE.test(part)) return false;
    }
  }

  const dashIdx = mainPart.indexOf("-");
  if (dashIdx !== -1) {
    prerelease = mainPart.slice(dashIdx + 1);
    mainPart = mainPart.slice(0, dashIdx);
    if (prerelease.length === 0) return false;
    for (const part of prerelease.split(".")) {
      if (!SEMVER_PRERELEASE_ID_RE.test(part)) return false;
    }
  }

  const segments = mainPart.split(".");
  if (segments.length < 1 || segments.length > 3) return false;

  let sawWildcard = false;
  for (const seg of segments) {
    if (SEMVER_WILDCARD_RE.test(seg)) {
      sawWildcard = true;
    } else if (SEMVER_NUM_RE.test(seg)) {
      if (sawWildcard) return false;
    } else {
      return false;
    }
  }

  // Prerelease and build metadata require a full numeric X.Y.Z core.
  if ((prerelease !== null || build !== null) && (segments.length !== 3 || sawWildcard)) {
    return false;
  }

  return true;
}

function isValidSemverComparator(token) {
  if (typeof token !== "string" || token.length === 0) return false;
  if (SEMVER_WILDCARD_RE.test(token)) return true;

  const match = SEMVER_LEADING_OP_RE.exec(token);
  if (!match) return false;
  const rest = match[2];
  if (!rest || /^[<>=^~]/.test(rest)) return false;
  return isValidPartialSemver(rest);
}

export function isValidSemverRange(range) {
  if (typeof range !== "string") return false;
  if (CONTROL_CHAR_RE.test(range)) return false;
  const trimmed = range.trim();
  if (trimmed.length === 0) return false;

  const sets = trimmed.split("||");
  for (const rawSet of sets) {
    const setStr = rawSet.trim();
    if (setStr.length === 0) return false;

    const hyphenParts = setStr.split(/\s+-\s+/);
    if (hyphenParts.length === 2) {
      const [left, right] = hyphenParts;
      if (!isValidPartialSemver(left) || !isValidPartialSemver(right)) {
        return false;
      }
      continue;
    }
    if (hyphenParts.length > 2) return false;

    const tokens = setStr.split(/\s+/);
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (SEMVER_STANDALONE_OP_RE.test(token)) {
        if (i + 1 >= tokens.length) return false;
        const nextToken = tokens[i + 1];
        if (/^[<>=^~]/.test(nextToken)) return false;
        if (!isValidPartialSemver(nextToken)) return false;
        i += 1;
      } else if (!isValidSemverComparator(token)) {
        return false;
      }
    }
  }

  return true;
}

function canonicalizeJson(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJson);
  }
  if (value !== null && typeof value === "object") {
    const sorted = Object.create(null);
    for (const key of Object.keys(value).sort(compareStrings)) {
      sorted[key] = canonicalizeJson(value[key]);
    }
    return sorted;
  }
  return value;
}

function jsonDeepEqual(a, b) {
  return JSON.stringify(canonicalizeJson(a)) === JSON.stringify(canonicalizeJson(b));
}

function readRegularJson(filePath) {
  let info;
  try {
    info = lstatSync(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") return { exists: false };
    return { exists: true, error: `cannot stat file: ${err.message}` };
  }
  if (info.isSymbolicLink()) {
    return { exists: true, error: "manifest must not be a symbolic link" };
  }
  if (!info.isFile()) {
    return { exists: true, error: "manifest must be a regular file" };
  }
  if (info.size === 0) {
    return { exists: true, error: "manifest file is empty" };
  }
  if (info.size > MAX_MANIFEST_BYTES) {
    return {
      exists: true,
      error: `manifest exceeds ${MAX_MANIFEST_BYTES} bytes (${info.size} bytes)`,
    };
  }
  try {
    const text = readFileSync(filePath, "utf8");
    return { exists: true, data: JSON.parse(text) };
  } catch (err) {
    return { exists: true, error: `invalid JSON: ${err.message}` };
  }
}

function checkRelativeAssetFile(pluginDir, relPath, fieldLabel, maxBytes, errors) {
  let current = pluginDir;
  for (const part of relPath.split("/")) {
    current = join(current, part);
    let info;
    try {
      info = lstatSync(current);
    } catch (err) {
      errors.push(`${fieldLabel}: missing asset "${relPath}" (${err.code || err.message})`);
      return;
    }
    if (info.isSymbolicLink()) {
      errors.push(`${fieldLabel}: asset path "${relPath}" traverses a symbolic link`);
      return;
    }
  }
  let stat;
  try {
    stat = lstatSync(current);
  } catch (err) {
    errors.push(`${fieldLabel}: cannot inspect asset "${relPath}" (${err.message})`);
    return;
  }
  if (!stat.isFile()) {
    errors.push(`${fieldLabel}: asset "${relPath}" is not a regular file`);
    return;
  }
  if (stat.size === 0 || stat.size > maxBytes) {
    errors.push(
      `${fieldLabel}: asset "${relPath}" must be non-empty and at most ${maxBytes} bytes (got ${stat.size})`,
    );
  }
}

function validateMediaArray(media, fieldPrefix, pluginDir, checkAssets, errors) {
  if (!Array.isArray(media)) {
    errors.push(`${fieldPrefix} must be an array`);
    return;
  }
  const seen = new Set();
  for (let idx = 0; idx < media.length; idx += 1) {
    const entry = media[idx];
    const fieldLabel = `${fieldPrefix}[${idx}]`;
    if (typeof entry !== "string" || entry.length === 0) {
      errors.push(`${fieldLabel}: must be a non-empty string`);
      continue;
    }
    if (seen.has(entry)) {
      errors.push(`${fieldLabel}: duplicate media entry "${entry}"`);
    }
    seen.add(entry);
    if (entry.startsWith("https://")) {
      if (!isValidHttpsUrl(entry)) {
        errors.push(`${fieldLabel}: invalid HTTPS URL "${entry}"`);
      }
    } else if (!isSafeRelativePath(entry) || !MEDIA_EXT_RE.test(entry)) {
      errors.push(
        `${fieldLabel}: must be a safe package-relative media path (.png/.jpg/.jpeg/.webp/.gif/.mp4/.webm) or https:// URL`,
      );
    } else if (checkAssets && pluginDir) {
      checkRelativeAssetFile(pluginDir, entry, fieldLabel, MAX_MEDIA_BYTES, errors);
    }
  }
}

function validateInputSchema(schema, pathLabel, errors) {
  if (!isPlainObject(schema)) {
    errors.push(`${pathLabel}: must be a JSON Schema object`);
    return;
  }
  if (schema.type !== "object") {
    errors.push(`${pathLabel}.type: must be "object"`);
  }
  let propKeys = null;
  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) {
      errors.push(`${pathLabel}.properties: must be an object`);
    } else {
      propKeys = new Set();
      for (const [propName, propSchema] of Object.entries(schema.properties)) {
        if (FORBIDDEN_PROTO_KEYS.has(propName)) {
          errors.push(`${pathLabel}.properties.${propName}: forbidden property name`);
          continue;
        }
        propKeys.add(propName);
        if (!isPlainObject(propSchema)) {
          errors.push(`${pathLabel}.properties.${propName}: must be a schema object`);
          continue;
        }
        if (propSchema.type !== undefined) {
          if (typeof propSchema.type === "string") {
            if (!VALID_SCHEMA_TYPES.has(propSchema.type)) {
              errors.push(
                `${pathLabel}.properties.${propName}.type: invalid JSON Schema type "${propSchema.type}"`,
              );
            }
          } else if (Array.isArray(propSchema.type)) {
            if (
              propSchema.type.length === 0 ||
              propSchema.type.some((t) => typeof t !== "string" || !VALID_SCHEMA_TYPES.has(t))
            ) {
              errors.push(`${pathLabel}.properties.${propName}.type: invalid union type array`);
            }
          } else {
            errors.push(`${pathLabel}.properties.${propName}.type: must be a string or array`);
          }
        }
        if (
          propSchema.minLength !== undefined &&
          (!Number.isInteger(propSchema.minLength) || propSchema.minLength < 0)
        ) {
          errors.push(`${pathLabel}.properties.${propName}.minLength: must be a non-negative integer`);
        }
        if (
          propSchema.maxLength !== undefined &&
          (!Number.isInteger(propSchema.maxLength) || propSchema.maxLength < 0)
        ) {
          errors.push(`${pathLabel}.properties.${propName}.maxLength: must be a non-negative integer`);
        }
        if (
          Number.isInteger(propSchema.minLength) &&
          Number.isInteger(propSchema.maxLength) &&
          propSchema.minLength > propSchema.maxLength
        ) {
          errors.push(`${pathLabel}.properties.${propName}: minLength exceeds maxLength`);
        }
        if (
          typeof propSchema.minimum === "number" &&
          typeof propSchema.maximum === "number" &&
          propSchema.minimum > propSchema.maximum
        ) {
          errors.push(`${pathLabel}.properties.${propName}: minimum exceeds maximum`);
        }
        if (propSchema.pattern !== undefined) {
          if (typeof propSchema.pattern !== "string") {
            errors.push(`${pathLabel}.properties.${propName}.pattern: must be a string`);
          } else {
            try {
              new RegExp(propSchema.pattern);
            } catch {
              errors.push(`${pathLabel}.properties.${propName}.pattern: invalid RegExp`);
            }
          }
        }
      }
    }
  }
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required)) {
      errors.push(`${pathLabel}.required: must be an array of strings`);
    } else {
      const seen = new Set();
      for (const reqKey of schema.required) {
        if (typeof reqKey !== "string" || reqKey.length === 0) {
          errors.push(`${pathLabel}.required: entries must be non-empty strings`);
          continue;
        }
        if (seen.has(reqKey)) {
          errors.push(`${pathLabel}.required: duplicate entry "${reqKey}"`);
        }
        seen.add(reqKey);
        if (propKeys !== null && !propKeys.has(reqKey)) {
          errors.push(`${pathLabel}.required: "${reqKey}" is not declared in properties`);
        }
      }
    }
  }
  if (
    schema.additionalProperties !== undefined &&
    typeof schema.additionalProperties !== "boolean" &&
    !isPlainObject(schema.additionalProperties)
  ) {
    errors.push(`${pathLabel}.additionalProperties: must be a boolean or object`);
  }
}

export function validateManifestObject(manifest, options = {}) {
  const {
    pluginDir = null,
    checkAssets = false,
    expectedDirName = null,
    requireDirNameMatch = false,
  } = options;
  const errors = [];

  if (!isPlainObject(manifest)) {
    return ["manifest root must be a JSON object"];
  }

  for (const key of Object.keys(manifest)) {
    if (FORBIDDEN_PROTO_KEYS.has(key) || !ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      errors.push(`unknown top-level field "${key}"`);
    }
  }

  if (manifest.$schema !== undefined && !isControlFreeNonEmptyString(manifest.$schema)) {
    errors.push("$schema must be a non-empty string without control characters");
  }

  // id
  if (typeof manifest.id !== "string" || manifest.id.length === 0) {
    errors.push('missing required string field "id"');
  } else {
    const idBytes = Buffer.byteLength(manifest.id, "utf8");
    if (idBytes > MAX_PLUGIN_ID_BYTES || !PLUGIN_ID_RE.test(manifest.id)) {
      errors.push(
        `id "${manifest.id}" must match ^[a-z][a-z0-9-]*$ and be at most ${MAX_PLUGIN_ID_BYTES} bytes (got ${idBytes})`,
      );
    }
    if (manifest.id === RESERVED_PLUGIN_ID) {
      errors.push(`id "${RESERVED_PLUGIN_ID}" is reserved and cannot be used by plugins`);
    }
    if (requireDirNameMatch && expectedDirName !== null && manifest.id !== expectedDirName) {
      errors.push(
        `id "${manifest.id}" must match built-in plugin directory name "${expectedDirName}"`,
      );
    }
  }

  // name & description (required, non-empty, control-char-free)
  if (!isControlFreeNonEmptyString(manifest.name)) {
    errors.push("name must be a non-empty string without control characters");
  }
  if (!isControlFreeNonEmptyString(manifest.description)) {
    errors.push("description must be a non-empty string without control characters");
  }

  // version / license
  for (const key of ["version", "license"]) {
    if (manifest[key] !== undefined && !isControlFreeNonEmptyString(manifest[key])) {
      errors.push(`${key} must be a non-empty string without control characters`);
    }
  }

  // repository
  if (manifest.repository !== undefined) {
    if (typeof manifest.repository === "string") {
      if (!isControlFreeNonEmptyString(manifest.repository)) {
        errors.push("repository string must be non-empty without control characters");
      }
    } else if (isPlainObject(manifest.repository)) {
      for (const key of Object.keys(manifest.repository)) {
        if (FORBIDDEN_PROTO_KEYS.has(key) || !ALLOWED_REPO_KEYS.has(key)) {
          errors.push(`repository: unknown field "${key}"`);
        }
      }
      if (!isControlFreeNonEmptyString(manifest.repository.url)) {
        errors.push("repository.url must be a non-empty string without control characters");
      }
      if (
        manifest.repository.type !== undefined &&
        !isControlFreeNonEmptyString(manifest.repository.type)
      ) {
        errors.push("repository.type must be a non-empty string without control characters");
      }
      if (
        manifest.repository.directory !== undefined &&
        !isSafeRelativePath(manifest.repository.directory)
      ) {
        errors.push("repository.directory must be a safe relative path");
      }
    } else {
      errors.push("repository must be a non-empty string or object");
    }
  }

  // bundleVersion
  if (manifest.bundleVersion !== undefined) {
    if (!Number.isInteger(manifest.bundleVersion) || manifest.bundleVersion < 1) {
      errors.push("bundleVersion must be an integer >= 1");
    }
  }

  // experimental
  if (manifest.experimental !== undefined && typeof manifest.experimental !== "boolean") {
    errors.push("experimental must be a boolean");
  }

  // icon
  if (manifest.icon !== undefined) {
    if (!isSafeRelativePath(manifest.icon) || !PNG_EXT_RE.test(manifest.icon)) {
      errors.push("icon must be a safe package-relative .png path");
    } else if (checkAssets && pluginDir) {
      checkRelativeAssetFile(pluginDir, manifest.icon, "icon", MAX_MEDIA_BYTES, errors);
    }
  }

  // requirements (requirements.paseo is required and must be a valid semver range)
  if (!isPlainObject(manifest.requirements)) {
    errors.push('missing required object field "requirements" with valid semver range "paseo"');
  } else {
    for (const [key, value] of Object.entries(manifest.requirements)) {
      if (FORBIDDEN_PROTO_KEYS.has(key) || !ALLOWED_REQUIREMENT_KEYS.has(key)) {
        errors.push(`requirements: unknown key "${key}"`);
      } else if (!isValidSemverRange(value)) {
        errors.push(
          `requirements.${key}: invalid semver range ${JSON.stringify(value)} (expected npm semver range such as ">=0.8.0")`,
        );
      }
    }
    if (manifest.requirements.paseo === undefined) {
      errors.push('requirements.paseo is required and must be a valid semver range');
    }
  }

  // media
  if (manifest.media !== undefined) {
    validateMediaArray(manifest.media, "media", pluginDir, checkAssets, errors);
  }

  // translations
  if (manifest.translations !== undefined) {
    if (!isPlainObject(manifest.translations)) {
      errors.push(
        "translations must be an object mapping canonical non-English BCP-47 locale tags to translation entries",
      );
    } else {
      for (const [locale, entry] of Object.entries(manifest.translations)) {
        const label = `translations["${locale}"]`;
        if (!isValidTranslationLocale(locale)) {
          errors.push(
            `${label}: locale key must be a canonical non-English BCP-47 language tag (for example, "zh-CN" or "fr")`,
          );
        }
        if (!isPlainObject(entry)) {
          errors.push(`${label}: must be an object`);
          continue;
        }
        const entryKeys = Object.keys(entry);
        if (entryKeys.length === 0) {
          errors.push(`${label}: must declare at least one of "name", "description", or "media"`);
          continue;
        }
        for (const key of entryKeys) {
          if (FORBIDDEN_PROTO_KEYS.has(key) || !ALLOWED_TRANSLATION_KEYS.has(key)) {
            errors.push(`${label}: unknown field "${key}"`);
          }
        }
        if (entry.name !== undefined && !isControlFreeNonEmptyString(entry.name)) {
          errors.push(`${label}.name: must be a non-empty string without control characters`);
        }
        if (entry.description !== undefined && !isControlFreeNonEmptyString(entry.description)) {
          errors.push(
            `${label}.description: must be a non-empty string without control characters`,
          );
        }
        if (entry.media !== undefined) {
          validateMediaArray(entry.media, `${label}.media`, pluginDir, checkAssets, errors);
        }
      }
    }
  }

  // permissions & capabilities
  for (const field of ["permissions", "capabilities"]) {
    if (manifest[field] !== undefined) {
      if (!Array.isArray(manifest[field])) {
        errors.push(`${field} must be an array of scope strings`);
      } else {
        const seen = new Set();
        for (let idx = 0; idx < manifest[field].length; idx += 1) {
          const scope = manifest[field][idx];
          if (
            typeof scope !== "string" ||
            scope.length === 0 ||
            scope.length > 128 ||
            !PERMISSION_SCOPE_RE.test(scope)
          ) {
            errors.push(
              `${field}[${idx}]: invalid scope "${scope}" (must match ^[a-z][a-z0-9._:-]*$, wildcards forbidden)`,
            );
            continue;
          }
          if (seen.has(scope)) {
            errors.push(`${field}[${idx}]: duplicate scope "${scope}"`);
          }
          seen.add(scope);
        }
      }
    }
  }

  // managerSummary
  if (manifest.managerSummary !== undefined) {
    const summary = manifest.managerSummary;
    if (!isPlainObject(summary)) {
      errors.push("managerSummary must be an object");
    } else {
      for (const key of Object.keys(summary)) {
        if (FORBIDDEN_PROTO_KEYS.has(key) || !ALLOWED_SUMMARY_KEYS.has(key)) {
          errors.push(`managerSummary: unknown field "${key}"`);
        }
      }
      if (
        typeof summary.id !== "string" ||
        summary.id.length === 0 ||
        summary.id.length > 120 ||
        !PLUGIN_ID_RE.test(summary.id)
      ) {
        errors.push("managerSummary.id must match ^[a-z][a-z0-9-]*$ (max 120 chars)");
      } else if (typeof manifest.id === "string" && summary.id !== manifest.id) {
        errors.push(
          `managerSummary.id ("${summary.id}") must match manifest id ("${manifest.id}")`,
        );
      }
      if (!isNonEmptyTrimmedString(summary.description) || summary.description.length > 240) {
        errors.push("managerSummary.description must be a non-empty string (max 240 chars)");
      }
    }
  }

  // managerActions
  if (manifest.managerActions !== undefined) {
    if (!isPlainObject(manifest.managerActions)) {
      errors.push("managerActions must be an object");
    } else {
      for (const [actionId, action] of Object.entries(manifest.managerActions)) {
        const label = `managerActions["${actionId}"]`;
        if (
          FORBIDDEN_PROTO_KEYS.has(actionId) ||
          actionId.length === 0 ||
          actionId.length > 96 ||
          !ACTION_NAME_RE.test(actionId) ||
          actionId.startsWith("hexu.")
        ) {
          errors.push(
            `${label}: invalid action ID (must match ^[a-z][a-zA-Z0-9_.-]*$, max 96 chars, not hexu.*)`,
          );
        }
        if (!isPlainObject(action)) {
          errors.push(`${label}: must be an object`);
          continue;
        }
        for (const key of Object.keys(action)) {
          if (FORBIDDEN_PROTO_KEYS.has(key) || !ALLOWED_ACTION_KEYS.has(key)) {
            errors.push(`${label}: unknown field "${key}"`);
          }
        }
        if (action.title !== undefined && !isControlFreeNonEmptyString(action.title)) {
          errors.push(`${label}.title: must be a non-empty string without control characters`);
        }
        if (action.description !== undefined && !isNonEmptyTrimmedString(action.description)) {
          errors.push(`${label}.description: must be a non-empty string`);
        }
        if (
          action.effect !== undefined &&
          (typeof action.effect !== "string" || !ALLOWED_EFFECTS.has(action.effect))
        ) {
          errors.push(`${label}.effect: must be "read" or "change"`);
        }
        if (action.hidden !== undefined && typeof action.hidden !== "boolean") {
          errors.push(`${label}.hidden: must be a boolean`);
        }
        if (action.rpc !== undefined && typeof action.rpc !== "boolean") {
          errors.push(`${label}.rpc: must be a boolean`);
        }
        if (
          action.route !== undefined &&
          (typeof action.route !== "string" || !ROUTE_RE.test(action.route))
        ) {
          errors.push(
            `${label}.route: must match "<GET|POST|PUT|PATCH|DELETE> /<path>" without whitespace or control chars`,
          );
        }
        if (action.input !== undefined) {
          validateInputSchema(action.input, `${label}.input`, errors);
        }
      }
    }
  }

  // wasm
  if (manifest.wasm !== undefined) {
    if (!isPlainObject(manifest.wasm)) {
      errors.push("wasm must be an object");
    } else {
      for (const key of Object.keys(manifest.wasm)) {
        if (FORBIDDEN_PROTO_KEYS.has(key) || !ALLOWED_WASM_KEYS.has(key)) {
          errors.push(`wasm: unknown field "${key}"`);
        }
      }
      if (manifest.wasm.abi !== 1) {
        errors.push(`wasm.abi must equal 1 (got ${JSON.stringify(manifest.wasm.abi)})`);
      }
      const hasUi = manifest.wasm.ui !== undefined;
      const hasServer = manifest.wasm.server !== undefined;
      if (!hasUi && !hasServer) {
        errors.push('wasm must declare at least one role ("ui" or "server")');
      }
      for (const role of ["ui", "server"]) {
        if (manifest.wasm[role] !== undefined) {
          const modPath = manifest.wasm[role];
          if (!isSafeRelativePath(modPath) || !modPath.endsWith(".wasm")) {
            errors.push(`wasm.${role} must be a safe relative .wasm file path`);
          }
        }
      }
    }
  }

  // build
  if (manifest.build !== undefined) {
    if (!Array.isArray(manifest.build) || manifest.build.length === 0) {
      errors.push("build must be a non-empty array of command arrays");
    } else {
      for (let i = 0; i < manifest.build.length; i += 1) {
        const cmd = manifest.build[i];
        if (
          !Array.isArray(cmd) ||
          cmd.length === 0 ||
          cmd.some((arg) => !isNonEmptyTrimmedString(arg))
        ) {
          errors.push(`build[${i}] must be a non-empty array of non-empty strings`);
        }
      }
    }
  }

  // wasm + build mutual exclusion
  if (manifest.wasm !== undefined && manifest.build !== undefined) {
    errors.push("wasm and build cannot both be declared in the same manifest");
  }

  return errors;
}

export function validatePluginDirectory(pluginDir, options = {}) {
  const {
    repoRoot = DEFAULT_PASEO_ROOT,
    tree = "builtin",
    requireDirNameMatch = tree === "builtin",
  } = options;
  const dirName = basename(pluginDir);
  const relPath = toPosixRelative(repoRoot, pluginDir);

  const paseoPath = join(pluginDir, PASEO_MANIFEST);
  const hexuPath = join(pluginDir, HEXU_MANIFEST);
  const paseo = readRegularJson(paseoPath);
  const hexu = readRegularJson(hexuPath);

  const manifests = [];
  const errors = [];

  if (!paseo.exists) {
    errors.push(`missing required manifest "${PASEO_MANIFEST}"`);
  } else {
    manifests.push(PASEO_MANIFEST);
    if (paseo.error) {
      errors.push(`${PASEO_MANIFEST}: ${paseo.error}`);
    }
  }

  if (hexu.exists) {
    manifests.push(HEXU_MANIFEST);
    if (hexu.error) {
      errors.push(`${HEXU_MANIFEST}: ${hexu.error}`);
    }
  }

  if (paseo.exists && hexu.exists && !paseo.error && !hexu.error) {
    if (!jsonDeepEqual(paseo.data, hexu.data)) {
      errors.push(
        `conflicting dual manifests: "${PASEO_MANIFEST}" and "${HEXU_MANIFEST}" must be equal`,
      );
    }
  }

  const manifest = !paseo.error && paseo.exists ? paseo.data : !hexu.error && hexu.exists ? hexu.data : undefined;
  if (manifest !== undefined) {
    errors.push(
      ...validateManifestObject(manifest, {
        pluginDir,
        checkAssets: true,
        expectedDirName: dirName,
        requireDirNameMatch,
      }),
    );
  }

  const id = isPlainObject(manifest) && typeof manifest.id === "string" ? manifest.id : null;
  const requirements = isPlainObject(manifest) && isPlainObject(manifest.requirements)
    ? manifest.requirements
    : null;
  const mediaCount = isPlainObject(manifest) && Array.isArray(manifest.media)
    ? manifest.media.length
    : 0;
  const translationLocales = isPlainObject(manifest) && isPlainObject(manifest.translations)
    ? Object.keys(manifest.translations).sort(compareStrings)
    : [];
  const hasIcon = isPlainObject(manifest) && typeof manifest.icon === "string";

  return {
    tree,
    directory: dirName,
    path: relPath,
    manifests,
    id,
    idMatchesDirectory: id !== null && id === dirName,
    requirements,
    mediaCount,
    translationLocales,
    hasIcon,
    ok: errors.length === 0,
    errors,
  };
}

function discoverChildPluginDirs(treeRoot) {
  let stat;
  try {
    stat = statSync(treeRoot);
  } catch (err) {
    return { dirs: [], error: `cannot access plugin tree "${treeRoot}": ${err.message}` };
  }
  if (!stat.isDirectory()) {
    return { dirs: [], error: `plugin tree "${treeRoot}" is not a directory` };
  }

  const entries = readdirSync(treeRoot, { withFileTypes: true }).sort((a, b) =>
    compareStrings(a.name, b.name),
  );
  const dirs = [];
  const symlinkErrors = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".") || IGNORED_DIR_NAMES.has(entry.name)) continue;
    const fullPath = join(treeRoot, entry.name);
    if (entry.isSymbolicLink()) {
      symlinkErrors.push({
        name: entry.name,
        path: fullPath,
        error: "plugin directory must not be a symbolic link",
      });
    } else if (entry.isDirectory()) {
      dirs.push(fullPath);
    }
  }

  return { dirs, symlinkErrors, error: null };
}

export function validatePaseoPlugins(repoRoot = DEFAULT_PASEO_ROOT) {
  const treeSpecs = [
    {
      kind: "builtin",
      rootRel: "plugins",
      rootDir: join(repoRoot, "plugins"),
      requireDirNameMatch: true,
    },
    {
      kind: "example",
      rootRel: "plugin-examples",
      rootDir: join(repoRoot, "plugin-examples"),
      requireDirNameMatch: false,
    },
  ];

  const plugins = [];
  const treeSummaries = {};
  let totalErrors = 0;

  for (const spec of treeSpecs) {
    const discovered = discoverChildPluginDirs(spec.rootDir);
    const treeSummary = {
      root: spec.rootRel,
      total: 0,
      passed: 0,
      failed: 0,
      errorCount: 0,
    };

    if (discovered.error) {
      treeSummary.failed += 1;
      treeSummary.errorCount += 1;
      totalErrors += 1;
      plugins.push({
        tree: spec.kind,
        directory: spec.rootRel,
        path: spec.rootRel,
        manifests: [],
        id: null,
        idMatchesDirectory: false,
        requirements: null,
        mediaCount: 0,
        translationLocales: [],
        hasIcon: false,
        ok: false,
        errors: [discovered.error],
      });
      treeSummaries[spec.kind] = treeSummary;
      continue;
    }

    for (const sym of discovered.symlinkErrors) {
      treeSummary.total += 1;
      treeSummary.failed += 1;
      treeSummary.errorCount += 1;
      totalErrors += 1;
      plugins.push({
        tree: spec.kind,
        directory: sym.name,
        path: toPosixRelative(repoRoot, sym.path),
        manifests: [],
        id: null,
        idMatchesDirectory: false,
        requirements: null,
        mediaCount: 0,
        translationLocales: [],
        hasIcon: false,
        ok: false,
        errors: [sym.error],
      });
    }

    const seenIds = new Map();
    for (const pluginDir of discovered.dirs) {
      const result = validatePluginDirectory(pluginDir, {
        repoRoot,
        tree: spec.kind,
        requireDirNameMatch: spec.requireDirNameMatch,
      });

      if (result.id !== null) {
        const previous = seenIds.get(result.id);
        if (previous !== undefined) {
          result.errors.push(
            `duplicate plugin id "${result.id}" within ${spec.rootRel}/ (also declared in "${previous}")`,
          );
          result.ok = false;
        } else {
          seenIds.set(result.id, result.path);
        }
      }

      treeSummary.total += 1;
      if (result.ok) {
        treeSummary.passed += 1;
      } else {
        treeSummary.failed += 1;
        treeSummary.errorCount += result.errors.length;
        totalErrors += result.errors.length;
      }
      plugins.push(result);
    }

    treeSummaries[spec.kind] = treeSummary;
  }

  const total = plugins.length;
  const passed = plugins.filter((p) => p.ok).length;
  const failed = total - passed;

  return {
    ok: failed === 0 && total > 0,
    summary: {
      total,
      passed,
      failed,
      errorCount: totalErrors,
      trees: treeSummaries,
    },
    plugins,
  };
}

export function runSelfTest() {
  const results = [];

  function checkCase(name, fn) {
    try {
      const err = fn();
      results.push({ name, ok: err === null, detail: err });
    } catch (error) {
      results.push({ name, ok: false, detail: `threw unexpected error: ${error.message}` });
    }
  }

  const baseValid = {
    id: "sample-plugin",
    name: "Sample Plugin",
    description: "A concise description of the sample plugin.",
    requirements: { paseo: ">=0.16.0" },
  };

  // 1. In-memory manifest object test cases
  const manifestCases = [
    {
      name: "accepts minimal valid Paseo manifest",
      manifest: baseValid,
      options: { expectedDirName: "sample-plugin", requireDirNameMatch: true },
      expectOk: true,
    },
    {
      name: "accepts full manifest with requirements, icon, media, translations, and build",
      manifest: {
        ...baseValid,
        icon: "assets/icon.png",
        requirements: {
          paseo: ">=0.14.0-beta.1",
          app: "^0.19.2 || >=0.20.0 <1.0.0",
          hexu: "1.2.3 - 2.3.4",
        },
        media: [
          "screenshots/shot.png",
          "screenshots/photo.jpg",
          "screenshots/photo2.jpeg",
          "screenshots/card.webp",
          "screenshots/anim.gif",
          "screenshots/clip.mp4",
          "screenshots/clip.webm",
          "https://example.com/demo.png?v=1",
        ],
        translations: {
          "zh-CN": {
            name: "示例插件",
            description: "用于验证双语翻译的示例。",
            media: ["screenshots/zh-CN.png", "https://example.com/zh-CN.webm"],
          },
          fr: {
            description: "Exemple de traduction.",
            media: [],
          },
          "zh-Hans-CN": { name: "简体示例" },
          "es-419": { name: "Complemento de ejemplo" },
        },
        build: [["pnpm", "build"]],
      },
      expectOk: true,
    },
    {
      name: "accepts valid wasm + managerSummary + managerActions manifest",
      manifest: {
        ...baseValid,
        wasm: { abi: 1, server: "dist/server.wasm", ui: "dist/ui.wasm" },
        permissions: ["workspace.read", "kv:plugin"],
        managerSummary: { id: "sample-plugin", description: "Compact summary." },
        managerActions: {
          "sample.run": {
            title: "Run Sample",
            description: "Runs the sample check.",
            effect: "read",
            rpc: true,
            input: {
              type: "object",
              properties: { limit: { type: "integer", minimum: 1, maximum: 50 } },
              required: ["limit"],
              additionalProperties: false,
            },
          },
        },
      },
      expectOk: true,
    },
    {
      name: "accepts example plugin with id different from directory name",
      manifest: { ...baseValid, id: "modal-ui-example" },
      options: { expectedDirName: "modal-ui", requireDirNameMatch: false },
      expectOk: true,
    },
    {
      name: "rejects built-in plugin with id mismatching directory name",
      manifest: { ...baseValid, id: "other-plugin" },
      options: { expectedDirName: "sample-plugin", requireDirNameMatch: true },
      expectOk: false,
    },
    {
      name: "rejects reserved id 'paseo'",
      manifest: { ...baseValid, id: "paseo" },
      expectOk: false,
    },
    {
      name: "rejects invalid id characters",
      manifest: { ...baseValid, id: "Bad_ID" },
      expectOk: false,
    },
    {
      name: "rejects id exceeding 128 bytes",
      manifest: { ...baseValid, id: "a".repeat(129) },
      expectOk: false,
    },
    {
      name: "accepts id at exact 128-byte limit",
      manifest: { ...baseValid, id: "a".repeat(128) },
      expectOk: true,
    },
    {
      name: "rejects missing or blank name",
      manifest: { ...baseValid, name: "   " },
      expectOk: false,
    },
    {
      name: "rejects control characters in name",
      manifest: { ...baseValid, name: "Line1\nLine2" },
      expectOk: false,
    },
    {
      name: "rejects missing or blank description",
      manifest: { ...baseValid, description: "" },
      expectOk: false,
    },
    {
      name: "rejects control characters in description",
      manifest: { ...baseValid, description: "Has\x07bell" },
      expectOk: false,
    },
    {
      name: "rejects missing requirements object",
      manifest: { id: "sample-plugin", name: "Sample", description: "Desc" },
      expectOk: false,
    },
    {
      name: "rejects missing requirements.paseo",
      manifest: { ...baseValid, requirements: { app: ">=0.19.0" } },
      expectOk: false,
    },
    {
      name: "rejects unknown requirements key",
      manifest: { ...baseValid, requirements: { paseo: ">=0.8.0", node: ">=20" } },
      expectOk: false,
    },
    {
      name: "rejects non-png icon",
      manifest: { ...baseValid, icon: "assets/icon.svg" },
      expectOk: false,
    },
    {
      name: "rejects traversal icon path",
      manifest: { ...baseValid, icon: "../icon.png" },
      expectOk: false,
    },
    {
      name: "rejects URL icon",
      manifest: { ...baseValid, icon: "https://example.com/icon.png" },
      expectOk: false,
    },
    {
      name: "rejects disallowed media extension",
      manifest: { ...baseValid, media: ["screenshots/diagram.svg"] },
      expectOk: false,
    },
    {
      name: "rejects traversal media path",
      manifest: { ...baseValid, media: ["../outside.png"] },
      expectOk: false,
    },
    {
      name: "rejects non-https media URL and empty https://",
      manifest: { ...baseValid, media: ["http://example.com/a.png", "https://"] },
      expectOk: false,
    },
    {
      name: "rejects duplicate media entries",
      manifest: { ...baseValid, media: ["a.png", "a.png"] },
      expectOk: false,
    },
    {
      name: "rejects English translation locale 'en'",
      manifest: { ...baseValid, translations: { en: { name: "English" } } },
      expectOk: false,
    },
    {
      name: "rejects regional English translation locale 'en-US'",
      manifest: { ...baseValid, translations: { "en-US": { description: "US English" } } },
      expectOk: false,
    },
    {
      name: "rejects non-canonical translation locale casing 'zh-cn'",
      manifest: { ...baseValid, translations: { "zh-cn": { name: "示例" } } },
      expectOk: false,
    },
    {
      name: "rejects prototype key '__proto__' in translations",
      manifest: JSON.parse(
        '{"id":"proto-test","name":"Proto","description":"Desc","requirements":{"paseo":">=0.8.0"},"translations":{"__proto__":{"name":"bad"}}}',
      ),
      expectOk: false,
    },
    {
      name: "rejects empty translation entry object",
      manifest: { ...baseValid, translations: { "zh-CN": {} } },
      expectOk: false,
    },
    {
      name: "rejects unknown key inside translation entry",
      manifest: { ...baseValid, translations: { "zh-CN": { desc: "示例" } } },
      expectOk: false,
    },
    {
      name: "rejects control characters inside translation entry",
      manifest: { ...baseValid, translations: { "zh-CN": { name: "bad\tname" } } },
      expectOk: false,
    },
    {
      name: "rejects wasm combined with build",
      manifest: {
        ...baseValid,
        wasm: { abi: 1, server: "server.wasm" },
        build: [["cargo", "build"]],
      },
      expectOk: false,
    },
    {
      name: "rejects unknown top-level key",
      manifest: { ...baseValid, unexpectedField: true },
      expectOk: false,
    },
  ];

  for (const tc of manifestCases) {
    checkCase(tc.name, () => {
      const errs = validateManifestObject(tc.manifest, tc.options ?? {});
      const ok = errs.length === 0;
      if (ok !== tc.expectOk) {
        return `expected ${tc.expectOk ? "valid" : "invalid"}, got ${JSON.stringify(errs)}`;
      }
      return null;
    });
  }

  // 2. SemVer range parser positive & negative cases
  const validRanges = [
    ">=0.8.0",
    ">0.22.4",
    ">=0.14.0-beta.1",
    ">=0.22.0-beta.1",
    "^0.8.0",
    "~0.8.0",
    "~>0.8.0",
    "=1.2.3",
    "v1.2.3",
    "^0.8.0 || ^0.9.0",
    ">=0.8.0 <1.0.0",
    ">= 0.8.0 < 1.0.0",
    "1.2.3 - 2.3.4",
    "1.2 - 2.3.4",
    "0.9.2+build.42",
    "0.21.4-nightly.20261215.1",
    "*",
    "1.x",
    "1.2.x",
    "1.x.x",
  ];
  for (const range of validRanges) {
    checkCase(`semver accepts "${range}"`, () =>
      isValidSemverRange(range) ? null : `expected "${range}" to be accepted`,
    );
  }

  const invalidRanges = [
    "",
    "   ",
    "latest",
    ">=potato",
    "0.8.0 nonsense",
    "1.2.3.4",
    "01.2.3",
    ">==0.8.0",
    "==0.8.0",
    ">=0.8.0-",
    ">=0.8.0+",
    ">=0.8.0-01",
    "|| >=0.8.0",
    ">=0.8.0 ||",
    "1.x.0",
    "*.1.0",
    ">= <=1.0.0",
    "1.0.0 - 2.0.0 - 3.0.0",
    "1.0.0\n2.0.0",
  ];
  for (const range of invalidRanges) {
    checkCase(`semver rejects ${JSON.stringify(range)}`, () =>
      !isValidSemverRange(range) ? null : `expected ${JSON.stringify(range)} to be rejected`,
    );
  }

  // 3. Filesystem-backed tests in an isolated temp directory (no repo mutations)
  const sandbox = mkdtempSync(join(tmpdir(), "check-paseo-plugins-"));
  try {
    const makePlugin = (relDir, files) => {
      const dir = join(sandbox, relDir);
      mkdirSync(dir, { recursive: true });
      for (const [relFile, content] of Object.entries(files)) {
        const target = join(dir, relFile);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content);
      }
      return dir;
    };

    const dummyPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    // 3a. Valid plugin with media, icon, translation media, and equal dual hexu-plugin.json (different key order)
    const dualOkDir = makePlugin("dual-ok/plugins/alpha-plugin", {
      [PASEO_MANIFEST]: JSON.stringify({
        id: "alpha-plugin",
        name: "Alpha Plugin",
        description: "Valid dual manifest with assets.",
        icon: "assets/icon.png",
        media: ["screenshots/a.png", "screenshots/clip.webm"],
        translations: {
          "zh-CN": {
            name: "阿尔法插件",
            media: ["screenshots/a-zh.png"],
          },
        },
        requirements: { paseo: ">=0.16.0" },
      }),
      [HEXU_MANIFEST]: JSON.stringify({
        requirements: { paseo: ">=0.16.0" },
        translations: {
          "zh-CN": {
            media: ["screenshots/a-zh.png"],
            name: "阿尔法插件",
          },
        },
        media: ["screenshots/a.png", "screenshots/clip.webm"],
        icon: "assets/icon.png",
        description: "Valid dual manifest with assets.",
        name: "Alpha Plugin",
        id: "alpha-plugin",
      }),
      "assets/icon.png": dummyPng,
      "screenshots/a.png": dummyPng,
      "screenshots/clip.webm": Buffer.from("webm-placeholder"),
      "screenshots/a-zh.png": dummyPng,
    });
    checkCase("fs: accepts equal dual manifests and verified regular assets", () => {
      const res = validatePluginDirectory(dualOkDir, {
        repoRoot: join(sandbox, "dual-ok"),
        tree: "builtin",
      });
      return res.ok ? null : `expected ok, got ${JSON.stringify(res.errors)}`;
    });

    // 3b. Conflicting dual manifests fail closed
    const dualDiffDir = makePlugin("dual-diff/plugins/beta-plugin", {
      [PASEO_MANIFEST]: JSON.stringify({
        id: "beta-plugin",
        name: "Beta",
        description: "One description.",
        requirements: { paseo: ">=0.16.0" },
      }),
      [HEXU_MANIFEST]: JSON.stringify({
        id: "beta-plugin",
        name: "Beta",
        description: "Different description.",
        requirements: { paseo: ">=0.16.0" },
      }),
    });
    checkCase("fs: rejects conflicting paseo-plugin.json and hexu-plugin.json", () => {
      const res = validatePluginDirectory(dualDiffDir, {
        repoRoot: join(sandbox, "dual-diff"),
        tree: "builtin",
      });
      return !res.ok && res.errors.some((e) => e.includes("conflicting dual manifests"))
        ? null
        : `expected conflict error, got ${JSON.stringify(res.errors)}`;
    });

    // 3c. Broken hexu-plugin.json fails closed
    const dualBadJsonDir = makePlugin("dual-bad-json/plugins/gamma-plugin", {
      [PASEO_MANIFEST]: JSON.stringify({
        id: "gamma-plugin",
        name: "Gamma",
        description: "Valid paseo manifest.",
        requirements: { paseo: ">=0.16.0" },
      }),
      [HEXU_MANIFEST]: "{ invalid json",
    });
    checkCase("fs: rejects malformed hexu-plugin.json alongside valid paseo-plugin.json", () => {
      const res = validatePluginDirectory(dualBadJsonDir, {
        repoRoot: join(sandbox, "dual-bad-json"),
        tree: "builtin",
      });
      return !res.ok && res.errors.some((e) => e.includes(HEXU_MANIFEST))
        ? null
        : `expected hexu-plugin.json error, got ${JSON.stringify(res.errors)}`;
    });

    // 3d. Missing and empty media/icon assets fail
    const badAssetsDir = makePlugin("bad-assets/plugins/delta-plugin", {
      [PASEO_MANIFEST]: JSON.stringify({
        id: "delta-plugin",
        name: "Delta",
        description: "Missing and empty assets.",
        icon: "assets/empty.png",
        media: ["screenshots/missing.png", "screenshots/empty.webp"],
        translations: { "zh-CN": { media: ["screenshots/missing-zh.png"] } },
        requirements: { paseo: ">=0.16.0" },
      }),
      "assets/empty.png": Buffer.alloc(0),
      "screenshots/empty.webp": Buffer.alloc(0),
    });
    checkCase("fs: rejects missing and zero-byte icon/media/translation assets", () => {
      const res = validatePluginDirectory(badAssetsDir, {
        repoRoot: join(sandbox, "bad-assets"),
        tree: "builtin",
      });
      const expectedChecks = [
        res.errors.some((e) => e.includes("icon:") && e.includes("non-empty")),
        res.errors.some((e) => e.includes("media[0]:") && e.includes("missing asset")),
        res.errors.some((e) => e.includes("media[1]:") && e.includes("non-empty")),
        res.errors.some(
          (e) => e.includes('translations["zh-CN"].media[0]:') && e.includes("missing asset"),
        ),
      ];
      return !res.ok && expectedChecks.every(Boolean)
        ? null
        : `expected all 4 asset errors, got ${JSON.stringify(res.errors)}`;
    });

    // 3e. Symlink escape on media asset fails
    const symlinkOutside = join(sandbox, "outside.png");
    writeFileSync(symlinkOutside, dummyPng);
    const symAssetDir = makePlugin("sym-asset/plugins/epsilon-plugin", {
      [PASEO_MANIFEST]: JSON.stringify({
        id: "epsilon-plugin",
        name: "Epsilon",
        description: "Symlink asset test.",
        media: ["screenshots/link.png"],
        requirements: { paseo: ">=0.16.0" },
      }),
    });
    mkdirSync(join(symAssetDir, "screenshots"), { recursive: true });
    symlinkSync(symlinkOutside, join(symAssetDir, "screenshots/link.png"));
    checkCase("fs: rejects symlinked media asset", () => {
      const res = validatePluginDirectory(symAssetDir, {
        repoRoot: join(sandbox, "sym-asset"),
        tree: "builtin",
      });
      return !res.ok && res.errors.some((e) => e.includes("symbolic link"))
        ? null
        : `expected symlink error, got ${JSON.stringify(res.errors)}`;
    });

    // 3f. Symlinked manifest fails
    const outsideManifest = join(sandbox, "outside-manifest.json");
    writeFileSync(
      outsideManifest,
      JSON.stringify({
        id: "zeta-plugin",
        name: "Zeta",
        description: "Symlink manifest test.",
        requirements: { paseo: ">=0.16.0" },
      }),
    );
    const symManifestDir = join(sandbox, "sym-manifest/plugins/zeta-plugin");
    mkdirSync(symManifestDir, { recursive: true });
    symlinkSync(outsideManifest, join(symManifestDir, PASEO_MANIFEST));
    checkCase("fs: rejects symlinked paseo-plugin.json", () => {
      const res = validatePluginDirectory(symManifestDir, {
        repoRoot: join(sandbox, "sym-manifest"),
        tree: "builtin",
      });
      return !res.ok && res.errors.some((e) => e.includes("symbolic link"))
        ? null
        : `expected manifest symlink error, got ${JSON.stringify(res.errors)}`;
    });

    // 3g. Duplicate plugin IDs within the same tree fail
    const dupRepo = join(sandbox, "dup-tree");
    makePlugin("dup-tree/plugins/one-plugin", {
      [PASEO_MANIFEST]: JSON.stringify({
        id: "one-plugin",
        name: "One",
        description: "Valid builtin.",
        requirements: { paseo: ">=0.16.0" },
      }),
    });
    makePlugin("dup-tree/plugin-examples/first-dir", {
      [PASEO_MANIFEST]: JSON.stringify({
        id: "shared-example-id",
        name: "First Example",
        description: "First declaration.",
        requirements: { paseo: ">=0.16.0" },
      }),
    });
    makePlugin("dup-tree/plugin-examples/second-dir", {
      [PASEO_MANIFEST]: JSON.stringify({
        id: "shared-example-id",
        name: "Second Example",
        description: "Duplicate declaration.",
        requirements: { paseo: ">=0.16.0" },
      }),
    });
    checkCase("fs: rejects duplicate plugin IDs within the same tree", () => {
      const report = validatePaseoPlugins(dupRepo);
      const dupPlugin = report.plugins.find((p) => p.directory === "second-dir");
      return !report.ok && dupPlugin && dupPlugin.errors.some((e) => e.includes("duplicate plugin id"))
        ? null
        : `expected duplicate id error, got ${JSON.stringify(report)}`;
    });

    // 3h. Missing paseo-plugin.json fails
    const missingDir = makePlugin("missing-manifest/plugins/empty-plugin", {
      "README.md": "# empty\n",
    });
    checkCase("fs: rejects plugin directory missing paseo-plugin.json", () => {
      const res = validatePluginDirectory(missingDir, {
        repoRoot: join(sandbox, "missing-manifest"),
        tree: "builtin",
      });
      return !res.ok && res.errors.some((e) => e.includes("missing required manifest"))
        ? null
        : `expected missing manifest error, got ${JSON.stringify(res.errors)}`;
    });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  return {
    ok: failed === 0,
    total: results.length,
    passed,
    failed,
    cases: results,
  };
}

function printHelp() {
  console.log(
    [
      "Usage: node scripts/check-paseo-plugins.mjs [options]",
      "",
      "Validate all Paseo built-in plugins (plugins/*) and example plugins",
      "(plugin-examples/*) against Paseo runtime manifest rules and",
      "hexu-core/docs/schemas/plugin-manifest.v1.schema.json.",
      "",
      "Options:",
      "  --json       Emit structured JSON output to stdout",
      "  --self-test  Run built-in positive and negative unit tests without mutating repo files",
      "  -h, --help   Show this help message",
    ].join("\n"),
  );
}

function parseArgs(argv) {
  const opts = { json: false, selfTest: false, help: false, unknown: [] };
  for (const arg of argv) {
    if (arg === "--json") opts.json = true;
    else if (arg === "--self-test") opts.selfTest = true;
    else if (arg === "-h" || arg === "--help") opts.help = true;
    else opts.unknown.push(arg);
  }
  return opts;
}

function main(argv) {
  const opts = parseArgs(argv);

  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.unknown.length > 0) {
    const message = `Unknown argument(s): ${opts.unknown.join(", ")}. Use --help for usage.`;
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, error: message }, null, 2));
    } else {
      console.error(message);
    }
    process.exitCode = 2;
    return;
  }

  if (opts.selfTest) {
    const report = runSelfTest();
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const tc of report.cases) {
        if (!tc.ok) {
          console.error(`FAIL [self-test] ${tc.name}: ${tc.detail}`);
        }
      }
      if (report.ok) {
        console.log(`PASS: self-test (${report.passed}/${report.total} cases passed, 0 failures).`);
      } else {
        console.error(`FAIL: self-test (${report.failed}/${report.total} cases failed).`);
      }
    }
    if (!report.ok) process.exitCode = 1;
    return;
  }

  const report = validatePaseoPlugins(DEFAULT_PASEO_ROOT);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const plugin of report.plugins) {
      if (!plugin.ok) {
        const manifestLabel = plugin.manifests.length > 0 ? plugin.manifests.join(", ") : "none";
        console.error(`FAIL [${plugin.tree}] ${plugin.path} (${manifestLabel}):`);
        for (const err of plugin.errors) {
          console.error(`  - ${err}`);
        }
      }
    }
    const builtinCount = report.summary.trees.builtin?.total ?? 0;
    const exampleCount = report.summary.trees.example?.total ?? 0;
    if (report.ok) {
      console.log(
        `PASS: ${report.summary.passed}/${report.summary.total} Paseo plugins (${builtinCount} built-in + ${exampleCount} examples), 0 errors.`,
      );
    } else {
      console.error(
        `FAIL: ${report.summary.failed}/${report.summary.total} Paseo plugins failed (${builtinCount} built-in + ${exampleCount} examples, ${report.summary.errorCount} errors).`,
      );
    }
  }

  if (!report.ok) {
    process.exitCode = 1;
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));

if (isEntrypoint) {
  main(process.argv.slice(2));
}
