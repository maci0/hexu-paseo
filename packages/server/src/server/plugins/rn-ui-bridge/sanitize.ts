import {
  UI_ELEMENTS_SCHEMA_V1,
  type BridgeEffect,
  type BridgeRenderResponse,
  type BridgeScreenSnapshot,
  type BridgeUiNode,
} from "./types.js";

export const BRIDGE_LIMITS = {
  maxRawBytes: 512 * 1024,
  maxDepth: 32,
  maxNodes: 1_024,
  maxStringLength: 4_096,
  maxTotalStringBytes: 256 * 1024,
  maxArrayItems: 512,
  maxSeries: 16,
  maxPointsPerSeries: 2_048,
  maxTableRows: 256,
  maxTableCols: 32,
  maxTableCells: 4_096,
  maxStreamLines: 512,
  maxChecklistItems: 512,
  maxFormFields: 64,
  maxBadges: 32,
  maxSegments: 32,
  maxEffects: 16,
} as const;

const SECRET_PATTERN =
  /(?:bearer\s+[a-z0-9._~+/-]{8,}|eyJ[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{8,}|(?:sk|pk|ghp|gho|github_pat|xox[baprs]|AKIA)[_-]?[a-zA-Z0-9]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;

const KNOWN_NODE_KINDS: ReadonlyMap<string, string> = new Map([
  // Standard Hexu AOT UI nodes
  ["vstack", "vstack"],
  ["v_stack", "vstack"],
  ["stack", "vstack"],
  ["column", "vstack"],
  ["hstack", "hstack"],
  ["h_stack", "hstack"],
  ["row", "hstack"],
  ["grid", "grid"],
  ["card", "card"],
  ["section", "section"],
  ["dialog", "dialog"],
  ["pressable", "pressable"],
  ["text", "text"],
  ["heading", "heading"],
  ["badge", "badge"],
  ["pill", "pill"],
  ["button", "button"],
  ["input", "input"],
  ["textfield", "input"],
  ["toggle", "switch"],
  ["switch", "switch"],
  ["select", "select"],
  ["list", "list"],
  ["table", "table"],
  ["copy", "copy"],
  ["divider", "divider"],
  ["empty", "empty"],
  ["icon", "icon"],
  ["spinner", "spinner"],
  // hexu.ui.elements@1 operational, structural, and vault elements
  ["metric_grid", "metric_grid"],
  ["metricgrid", "metric_grid"],
  ["metric_card", "metric_card"],
  ["metriccard", "metric_card"],
  ["data_table", "data_table"],
  ["datatable", "data_table"],
  ["callout", "callout"],
  ["key_value_grid", "key_value_grid"],
  ["keyvaluegrid", "key_value_grid"],
  ["stepper", "stepper"],
  ["diff_strip", "diff_strip"],
  ["diffstrip", "diff_strip"],
  ["split", "split"],
  ["tabs", "tabs"],
  ["segmented_progress", "segmented_progress"],
  ["segmentedprogress", "segmented_progress"],
  ["status_grid", "status_grid"],
  ["statusgrid", "status_grid"],
  ["stream_feed", "stream_feed"],
  ["streamfeed", "stream_feed"],
  ["checklist_tree", "checklist_tree"],
  ["checklisttree", "checklist_tree"],
  ["action_bar", "action_bar"],
  ["actionbar", "action_bar"],
  ["control_form", "control_form"],
  ["controlform", "control_form"],
  ["command_preview", "command_preview"],
  ["commandpreview", "command_preview"],
  ["secret_field", "secret_field"],
  ["secretfield", "secret_field"],
  ["countdown_code", "countdown_code"],
  ["countdowncode", "countdown_code"],
  ["badge_row", "badge_row"],
  ["badgerow", "badge_row"],
  // Scientific visualizations
  ["line_plot", "line_plot"],
  ["lineplot", "line_plot"],
  ["scatter_plot", "scatter_plot"],
  ["scatterplot", "scatter_plot"],
  ["bar_chart", "bar_chart"],
  ["barchart", "bar_chart"],
  ["histogram", "histogram"],
  ["heatmap", "heatmap"],
  ["sparkline", "sparkline"],
]);

interface BudgetState {
  nodes: number;
  stringBytes: number;
  redacted: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalKind(raw: string): { kind: string; known: boolean } {
  const normalized = raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[-\s]+/g, "_")
    .toLowerCase();
  const mapped = KNOWN_NODE_KINDS.get(normalized);
  if (mapped) return { kind: mapped, known: true };
  return { kind: "unsupported", known: false };
}

function clampString(
  value: unknown,
  budget: BudgetState,
  maxLen: number = BRIDGE_LIMITS.maxStringLength,
): string {
  if (typeof value !== "string") return "";
  let text = value;
  if (text.length > maxLen) {
    text = text.slice(0, maxLen);
  }
  const bytes = Buffer.byteLength(text, "utf8");
  if (budget.stringBytes + bytes > BRIDGE_LIMITS.maxTotalStringBytes) {
    const remaining = Math.max(0, BRIDGE_LIMITS.maxTotalStringBytes - budget.stringBytes);
    text = Buffer.from(text, "utf8").subarray(0, remaining).toString("utf8");
    budget.stringBytes = BRIDGE_LIMITS.maxTotalStringBytes;
    return text;
  }
  budget.stringBytes += bytes;
  return text;
}

function optionalString(
  value: unknown,
  budget: BudgetState,
  maxLen: number = BRIDGE_LIMITS.maxStringLength,
): string | undefined {
  if (typeof value !== "string") return undefined;
  return clampString(value, budget, maxLen);
}

function finiteNumber(value: unknown, fallback?: number): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return fallback;
}

function firstArray(...candidates: unknown[]): unknown[] {
  return candidates.find((candidate): candidate is unknown[] => Array.isArray(candidate)) ?? [];
}

/** Reads a flag that is on unless the plugin sent a value for either spelling. */
function defaultTrueFlag(value: unknown, alias: unknown): boolean {
  return value === undefined && alias === undefined ? true : Boolean(value ?? alias);
}

function sanitizeTone(value: unknown): string {
  if (typeof value !== "string") return "neutral";
  const lower = value.trim().toLowerCase();
  if (
    lower === "neutral" ||
    lower === "accent" ||
    lower === "info" ||
    lower === "success" ||
    lower === "warning" ||
    lower === "danger" ||
    lower === "muted"
  ) {
    return lower;
  }
  return "neutral";
}

export function looksLikeRawSecret(value: string): boolean {
  if (!value) return false;
  if (SECRET_PATTERN.test(value)) return true;
  // Detect high-entropy token-like strings that are not mask characters.
  const trimmed = value.trim();
  if (trimmed.length >= 24 && !/[•*xX\s]/.test(trimmed) && /^[A-Za-z0-9+/_=-]+$/.test(trimmed)) {
    const classes =
      (/[a-z]/.test(trimmed) ? 1 : 0) +
      (/[A-Z]/.test(trimmed) ? 1 : 0) +
      (/[0-9]/.test(trimmed) ? 1 : 0);
    if (classes >= 3) return true;
  }
  return false;
}

function scrubSecretText(text: string, budget: BudgetState): { text: string; redacted: boolean } {
  if (!SECRET_PATTERN.test(text)) return { text, redacted: false };
  budget.redacted = true;
  return {
    text: text.replace(new RegExp(SECRET_PATTERN.source, "gi"), "<REDACTED>"),
    redacted: true,
  };
}

function sanitizeStyle(raw: unknown, budget: BudgetState): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of [
    "widthPt",
    "heightPt",
    "minHeightPt",
    "flexGrow",
    "gapPt",
    "paddingPt",
    "cornerRadiusPt",
    "padding",
    "gap",
    "borderRadius",
  ]) {
    const n = finiteNumber(raw[key]);
    if (n !== undefined && n >= 0 && n <= 4096) out[key] = n;
  }
  if (typeof raw.tone === "string") out.tone = sanitizeTone(raw.tone);
  if (typeof raw.color === "string") out.color = clampString(raw.color, budget, 64);
  if (typeof raw.backgroundColor === "string")
    out.backgroundColor = clampString(raw.backgroundColor, budget, 64);
  if (typeof raw.hidden === "boolean") out.hidden = raw.hidden;
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeChildren(
  rawChildren: unknown,
  depth: number,
  budget: BudgetState,
): BridgeUiNode[] {
  if (!Array.isArray(rawChildren)) return [];
  const limit = Math.min(rawChildren.length, BRIDGE_LIMITS.maxArrayItems);
  const children: BridgeUiNode[] = [];
  for (let i = 0; i < limit; i++) {
    children.push(sanitizeNode(rawChildren[i], depth + 1, budget));
  }
  return children;
}

function sanitizeSelectOptions(rawOptions: unknown, budget: BudgetState) {
  if (!Array.isArray(rawOptions)) return [];
  const limit = Math.min(rawOptions.length, 128);
  const out: Array<{ value: string; label: string; detail?: string; actionId?: string }> = [];
  for (let i = 0; i < limit; i++) {
    const item = rawOptions[i];
    if (!isRecord(item)) continue;
    const value = clampString(item.value, budget, 256);
    const label = clampString(item.label ?? item.value, budget, 256);
    const detail = optionalString(item.detail, budget, 256);
    const actionId = optionalString(item.actionId ?? item.action_id, budget, 128);
    out.push({
      value,
      label,
      ...(detail ? { detail } : {}),
      ...(actionId ? { actionId } : {}),
    });
  }
  return out;
}

function readRequireServerToken(raw: Record<string, unknown>): boolean {
  if (typeof raw.requireServerToken === "boolean") return raw.requireServerToken;
  if (typeof raw.require_server_token === "boolean") return raw.require_server_token;
  return true;
}

function sanitizeConfirmGate(raw: unknown, budget: BudgetState) {
  if (!isRecord(raw)) return undefined;
  return {
    promptLabel: clampString(raw.promptLabel ?? raw.prompt_label ?? "Confirm action?", budget, 256),
    confirmLabel: clampString(raw.confirmLabel ?? raw.confirm_label ?? "Confirm", budget, 128),
    cancelLabel: clampString(raw.cancelLabel ?? raw.cancel_label ?? "Cancel", budget, 128),
    requireServerToken: readRequireServerToken(raw),
  };
}

function sanitizeSparkline(raw: unknown, budget: BudgetState): BridgeUiNode | undefined {
  if (!isRecord(raw)) return undefined;
  const rawValues = Array.isArray(raw.values) ? raw.values : [];
  const values: number[] = [];
  const limit = Math.min(rawValues.length, BRIDGE_LIMITS.maxPointsPerSeries);
  for (let i = 0; i < limit; i++) {
    const v = finiteNumber(rawValues[i]);
    if (v !== undefined) values.push(v);
  }
  return {
    kind: "sparkline",
    id: optionalString(raw.id, budget, 128),
    sparklineKind: optionalString(raw.sparklineKind ?? raw.kind, budget, 32) ?? "area_line",
    values,
    latestLabel: optionalString(raw.latestLabel ?? raw.latest_label, budget, 128),
    tone: sanitizeTone(raw.tone),
  };
}

type NodeSanitizer = (
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
  depth: number,
) => BridgeUiNode;

function sanitizeContainerNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
  depth: number,
): BridgeUiNode {
  const title = optionalString(raw.title, budget, 256);
  const subtitle = optionalString(raw.subtitle, budget, 512);
  const columns = finiteNumber(raw.columns);
  return {
    ...base,
    ...(title ? { title } : {}),
    ...(subtitle ? { subtitle } : {}),
    ...(columns !== undefined ? { columns: Math.max(1, Math.min(6, Math.trunc(columns))) } : {}),
    children: sanitizeChildren(raw.children, depth, budget),
  };
}

function sanitizeDialogNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
  depth: number,
): BridgeUiNode {
  return {
    ...base,
    title: clampString(raw.title, budget, 256),
    closeId: clampString(raw.closeId ?? raw.close_action_id ?? raw.closeActionId, budget, 128),
    children: sanitizeChildren(raw.children, depth, budget),
  };
}

function sanitizePressableNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
  depth: number,
): BridgeUiNode {
  return {
    ...base,
    actionId: clampString(raw.actionId ?? raw.action_id, budget, 128),
    tooltip: optionalString(raw.tooltip, budget, 256),
    disabled: Boolean(raw.disabled),
    children: sanitizeChildren(raw.children, depth, budget),
  };
}

function sanitizeTextNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const runs = Array.isArray(raw.runs)
    ? raw.runs.slice(0, 64).flatMap((run) => {
        if (!isRecord(run)) return [];
        return [
          {
            text: clampString(run.text, budget, 1024),
            bold: Boolean(run.bold),
            color: optionalString(run.color, budget, 64),
          },
        ];
      })
    : undefined;
  const level = finiteNumber(raw.level);
  return {
    ...base,
    text: clampString(raw.text ?? raw.label ?? "", budget),
    bold: base.kind === "heading" ? true : Boolean(raw.bold),
    muted: Boolean(raw.muted),
    mono: Boolean(raw.mono),
    selectable: Boolean(raw.selectable),
    ...(level !== undefined ? { level: Math.max(1, Math.min(6, Math.trunc(level))) } : {}),
    ...(runs && runs.length > 0 ? { runs } : {}),
  };
}

function sanitizeBadgeNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  return {
    ...base,
    text: clampString(raw.text ?? raw.label ?? "", budget, 256),
    tone: sanitizeTone(raw.tone),
    actionId: optionalString(raw.actionId ?? raw.action_id, budget, 128),
  };
}

function sanitizePillNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  return {
    ...base,
    label: clampString(raw.label ?? raw.text ?? "", budget, 256),
    icon: optionalString(raw.icon, budget, 64),
    tooltip: optionalString(raw.tooltip, budget, 256),
    actionId: optionalString(raw.actionId ?? raw.action_id, budget, 128),
    active: Boolean(raw.active),
    disabled: Boolean(raw.disabled),
    badge: optionalString(raw.badge, budget, 64),
    tone: sanitizeTone(raw.tone),
  };
}

function sanitizeButtonNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  return {
    ...base,
    label: clampString(raw.label ?? raw.text ?? "", budget, 256),
    actionId: clampString(raw.actionId ?? raw.action_id, budget, 128),
    disabled: Boolean(raw.disabled),
    tone: sanitizeTone(raw.tone),
  };
}

function sanitizeInputNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  return {
    ...base,
    inputId: clampString(raw.inputId ?? raw.input_id ?? raw.id, budget, 128),
    value: clampString(raw.value ?? "", budget),
    placeholder: clampString(raw.placeholder ?? "", budget, 256),
    label: optionalString(raw.label, budget, 256),
    multiline: Boolean(raw.multiline),
    editable: raw.editable === undefined ? true : Boolean(raw.editable),
  };
}

function sanitizeSwitchNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  return {
    ...base,
    label: clampString(raw.label ?? "", budget, 256),
    value: Boolean(raw.value),
    actionId: clampString(raw.actionId ?? raw.action_id ?? raw.id, budget, 128),
    disabled: Boolean(raw.disabled),
  };
}

function sanitizeSelectNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  return {
    ...base,
    label: clampString(raw.label ?? "", budget, 256),
    value: clampString(raw.value ?? "", budget, 256),
    display: optionalString(raw.display, budget, 256),
    disabled: Boolean(raw.disabled),
    options: sanitizeSelectOptions(raw.options, budget),
  };
}

function sanitizeListNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const items = Array.isArray(raw.items)
    ? raw.items.slice(0, BRIDGE_LIMITS.maxArrayItems).map((item) => {
        if (typeof item === "string") {
          return { label: clampString(item, budget, 512) };
        }
        if (isRecord(item)) {
          return {
            id: optionalString(item.id, budget, 128),
            label: clampString(item.label ?? item.title ?? item.text ?? "", budget, 512),
            detail: optionalString(item.detail ?? item.subtitle, budget, 512),
            badge: optionalString(item.badge, budget, 128),
            tone: sanitizeTone(item.tone),
            actionId: optionalString(item.actionId ?? item.action_id, budget, 128),
          };
        }
        return { label: "" };
      })
    : [];
  return {
    ...base,
    title: optionalString(raw.title, budget, 256),
    items,
  };
}

function sanitizeCopyNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  return {
    ...base,
    label: optionalString(raw.label, budget, 256),
    value: clampString(raw.value ?? raw.text ?? "", budget, 1024),
    actionId: optionalString(raw.actionId ?? raw.action_id, budget, 128),
  };
}

function sanitizeEmptyNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  return {
    ...base,
    title: clampString(raw.title ?? "Nothing to display", budget, 256),
    description: optionalString(raw.description ?? raw.body ?? raw.text, budget, 512),
  };
}

function sanitizeIconNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  return {
    ...base,
    name: clampString(raw.name ?? "", budget, 64),
    size: finiteNumber(raw.size ?? raw.sizePt ?? raw.size_pt),
  };
}

function sanitizeSpinnerNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  return {
    ...base,
    label: optionalString(raw.label, budget, 128),
  };
}

function sanitizeMetricGridNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
  depth: number,
): BridgeUiNode {
  const rawItems = firstArray(raw.items, raw.metrics, raw.children);
  const columns = finiteNumber(raw.columns, 2) ?? 2;
  return {
    ...base,
    title: optionalString(raw.title, budget, 256),
    columns: Math.max(1, Math.min(4, Math.trunc(columns))),
    items: rawItems.slice(0, 32).map((item) => {
      if (isRecord(item) && (item.kind || item.type)) {
        return sanitizeNode(item, depth + 1, budget);
      }
      return sanitizeNode(
        { ...(isRecord(item) ? item : {}), kind: "metric_card" },
        depth + 1,
        budget,
      );
    }),
  };
}

function sanitizeMetricCardNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const meter = finiteNumber(raw.meterRatio ?? raw.meter_ratio);
  return {
    ...base,
    label: clampString(raw.label ?? raw.title ?? "", budget, 256),
    value: clampString(String(raw.value ?? ""), budget, 128),
    unit: optionalString(raw.unit, budget, 64),
    deltaLabel: optionalString(raw.deltaLabel ?? raw.delta_label ?? raw.delta, budget, 128),
    deltaTone: sanitizeTone(raw.deltaTone ?? raw.delta_tone ?? raw.tone),
    detail: optionalString(raw.detail, budget, 256),
    ...(meter !== undefined ? { meterRatio: Math.max(0, Math.min(1, meter)) } : {}),
    ...(raw.sparkline ? { sparkline: sanitizeSparkline(raw.sparkline, budget) } : {}),
  };
}

function sanitizeTableColumns(raw: unknown, budget: BudgetState) {
  const rawCols = Array.isArray(raw) ? raw : [];
  return rawCols.slice(0, BRIDGE_LIMITS.maxTableCols).map((col, idx) => {
    if (typeof col === "string") {
      return {
        id: `col_${idx}`,
        label: clampString(col, budget, 128),
        align: "left",
        sortable: false,
      };
    }
    if (isRecord(col)) {
      return {
        id: clampString(col.id ?? `col_${idx}`, budget, 128),
        label: clampString(col.label ?? col.title ?? `Col ${idx + 1}`, budget, 128),
        align: optionalString(col.align, budget, 16) ?? "left",
        sortable: Boolean(col.sortable),
      };
    }
    return { id: `col_${idx}`, label: `Col ${idx + 1}`, align: "left", sortable: false };
  });
}

function readTableRowCells(rawRow: unknown): unknown[] {
  if (Array.isArray(rawRow)) return rawRow;
  return isRecord(rawRow) && Array.isArray(rawRow.cells) ? rawRow.cells : [];
}

function sanitizeTableCell(
  cell: unknown,
  budget: BudgetState,
): Record<string, unknown> | undefined {
  if (typeof cell === "string" || typeof cell === "number" || typeof cell === "boolean") {
    return { kind: "text", text: clampString(String(cell), budget, 512) };
  }
  if (!isRecord(cell)) return undefined;
  const cellKind = String(cell.kind ?? "text").toLowerCase();
  if (cellKind === "badge") {
    return {
      kind: "badge",
      text: clampString(cell.text ?? "", budget, 128),
      tone: sanitizeTone(cell.tone),
    };
  }
  if (cellKind === "number") {
    return {
      kind: "number",
      value: finiteNumber(cell.value, 0) ?? 0,
      display: clampString(cell.display ?? String(cell.value ?? ""), budget, 128),
      tone: sanitizeTone(cell.tone),
    };
  }
  if (cellKind === "meter") {
    const ratio = finiteNumber(cell.ratio, 0) ?? 0;
    return {
      kind: "meter",
      ratio: Math.max(0, Math.min(1, ratio)),
      label: optionalString(cell.label, budget, 64),
      tone: sanitizeTone(cell.tone),
    };
  }
  return {
    kind: "text",
    text: clampString(cell.text ?? cell.display ?? "", budget, 512),
    muted: Boolean(cell.muted),
    mono: Boolean(cell.mono),
  };
}

function sanitizeTableRows(raw: unknown, budget: BudgetState) {
  const rawRows = Array.isArray(raw) ? raw : [];
  let cellCount = 0;
  const rows: Array<{ id: string; cells: Array<Record<string, unknown>> }> = [];
  for (let r = 0; r < Math.min(rawRows.length, BRIDGE_LIMITS.maxTableRows); r++) {
    const rawRow = rawRows[r];
    const rawCells = readTableRowCells(rawRow);
    const rowId = isRecord(rawRow) ? clampString(rawRow.id ?? `row_${r}`, budget, 128) : `row_${r}`;
    const cells: Array<Record<string, unknown>> = [];
    for (let c = 0; c < Math.min(rawCells.length, BRIDGE_LIMITS.maxTableCols); c++) {
      if (++cellCount > BRIDGE_LIMITS.maxTableCells) break;
      const sanitized = sanitizeTableCell(rawCells[c], budget);
      if (sanitized) cells.push(sanitized);
    }
    rows.push({ id: rowId, cells });
    if (cellCount >= BRIDGE_LIMITS.maxTableCells) break;
  }
  return rows;
}

function sanitizeDataTableNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const columns = sanitizeTableColumns(raw.columns, budget);
  const rows = sanitizeTableRows(raw.rows, budget);
  return {
    ...base,
    kind: "data_table",
    title: optionalString(raw.title, budget, 256),
    columns,
    rows,
    sortBy: optionalString(raw.sortBy ?? raw.sort_by, budget, 128),
    sortDescending: Boolean(raw.sortDescending ?? raw.sort_descending),
    filterable: Boolean(raw.filterable),
    filterQuery: clampString(raw.filterQuery ?? raw.filter_query ?? "", budget, 256),
    selectedRowId: optionalString(raw.selectedRowId ?? raw.selected_row_id, budget, 128),
  };
}

function sanitizeCalloutNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  return {
    ...base,
    tone: sanitizeTone(raw.tone),
    title: optionalString(raw.title, budget, 256),
    body: clampString(raw.body ?? raw.text ?? "", budget),
    actionLabel: optionalString(raw.actionLabel ?? raw.action_label, budget, 128),
    actionId: optionalString(raw.actionId ?? raw.action_id, budget, 128),
  };
}

function sanitizeKeyValueGridNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const rawEntries = firstArray(raw.entries, raw.items);
  const entries = rawEntries.slice(0, 128).flatMap((entry) => {
    if (!isRecord(entry)) return [];
    return [
      {
        key: clampString(entry.key ?? entry.label ?? "", budget, 256),
        value: clampString(String(entry.value ?? ""), budget, 1024),
        mono: Boolean(entry.mono),
        tone: sanitizeTone(entry.tone),
      },
    ];
  });
  const columns = finiteNumber(raw.columns, 2) ?? 2;
  return {
    ...base,
    title: optionalString(raw.title, budget, 256),
    columns: Math.max(1, Math.min(4, Math.trunc(columns))),
    entries,
  };
}

function sanitizeStepperNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
  const steps = rawSteps.slice(0, 64).flatMap((step, idx) => {
    if (!isRecord(step)) return [];
    return [
      {
        id: clampString(step.id ?? `step_${idx}`, budget, 128),
        label: clampString(step.label ?? step.title ?? "", budget, 256),
        detail: optionalString(step.detail, budget, 512),
        status: clampString(step.status ?? "pending", budget, 32).toLowerCase(),
      },
    ];
  });
  return {
    ...base,
    steps,
    compact: Boolean(raw.compact),
  };
}

function diffLineKind(value: number): -1 | 0 | 1 {
  if (value < 0) return -1;
  return value > 0 ? 1 : 0;
}

function sanitizeDiffStripNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const rawLines = Array.isArray(raw.lines) ? raw.lines : [];
  const lines = rawLines.slice(0, 256).flatMap((line) => {
    if (!isRecord(line)) return [];
    const k = finiteNumber(line.kind, 0) ?? 0;
    const scrubbed = scrubSecretText(clampString(line.text ?? "", budget, 1024), budget);
    return [
      {
        kind: diffLineKind(k),
        oldLine: finiteNumber(line.oldLine ?? line.old_line),
        newLine: finiteNumber(line.newLine ?? line.new_line),
        text: scrubbed.text,
      },
    ];
  });
  return {
    ...base,
    path: clampString(raw.path ?? "", budget, 512),
    addedLines: Math.max(0, Math.trunc(finiteNumber(raw.addedLines ?? raw.added_lines, 0) ?? 0)),
    removedLines: Math.max(
      0,
      Math.trunc(finiteNumber(raw.removedLines ?? raw.removed_lines, 0) ?? 0),
    ),
    collapsed: Boolean(raw.collapsed),
    lines,
  };
}

function sanitizeSplitNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
  depth: number,
): BridgeUiNode {
  const left = raw.left !== undefined ? sanitizeNode(raw.left, depth + 1, budget) : undefined;
  const right = raw.right !== undefined ? sanitizeNode(raw.right, depth + 1, budget) : undefined;
  const children =
    left || right
      ? [left, right].filter((n): n is BridgeUiNode => Boolean(n))
      : sanitizeChildren(raw.children, depth, budget).slice(0, 2);
  const ratio = finiteNumber(raw.ratio, 0.5) ?? 0.5;
  return {
    ...base,
    ratio: Math.max(0.15, Math.min(0.85, ratio)),
    children,
  };
}

function sanitizeTabContent(
  tab: Record<string, unknown>,
  budget: BudgetState,
  depth: number,
): BridgeUiNode {
  if (tab.content !== undefined) return sanitizeNode(tab.content, depth + 1, budget);
  if (tab.tree !== undefined) return sanitizeNode(tab.tree, depth + 1, budget);
  return {
    kind: "vstack",
    children: sanitizeChildren(tab.children, depth, budget),
  };
}

function sanitizeTabsNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
  depth: number,
): BridgeUiNode {
  const rawTabs = Array.isArray(raw.tabs) ? raw.tabs : [];
  const tabs = rawTabs.slice(0, 24).flatMap((tab, idx) => {
    if (!isRecord(tab)) return [];
    return [
      {
        id: clampString(tab.id ?? `tab_${idx}`, budget, 128),
        label: clampString(tab.label ?? tab.title ?? `Tab ${idx + 1}`, budget, 128),
        badge: optionalString(tab.badge, budget, 64),
        content: sanitizeTabContent(tab, budget, depth),
      },
    ];
  });
  return {
    ...base,
    activeTabId: optionalString(raw.activeTabId ?? raw.active_tab_id, budget, 128),
    tabs,
  };
}

function sanitizeSegmentedProgressNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const rawSegments = Array.isArray(raw.segments) ? raw.segments : [];
  const segments = rawSegments.slice(0, BRIDGE_LIMITS.maxSegments).flatMap((seg, idx) => {
    if (!isRecord(seg)) return [];
    const count = Math.max(0, finiteNumber(seg.count ?? seg.value, 0) ?? 0);
    return [
      {
        id: clampString(seg.id ?? `seg_${idx}`, budget, 128),
        label: clampString(seg.label ?? "", budget, 128),
        count,
        tone: sanitizeTone(seg.tone),
        actionId: optionalString(seg.actionId ?? seg.action_id, budget, 128),
      },
    ];
  });
  const rawWorkers = Array.isArray(raw.workerBars ?? raw.worker_bars)
    ? ((raw.workerBars ?? raw.worker_bars) as unknown[])
    : [];
  const workerBars = rawWorkers.slice(0, BRIDGE_LIMITS.maxSegments).flatMap((wb, idx) => {
    if (!isRecord(wb)) return [];
    const timeoutMs = Math.max(1, finiteNumber(wb.timeoutMs ?? wb.timeout_ms, 1) ?? 1);
    const elapsedMs = Math.max(0, finiteNumber(wb.elapsedMs ?? wb.elapsed_ms, 0) ?? 0);
    return [
      {
        workerId: clampString(wb.workerId ?? wb.worker_id ?? `w_${idx}`, budget, 128),
        label: clampString(wb.label ?? "", budget, 128),
        elapsedMs,
        timeoutMs,
        tone: sanitizeTone(wb.tone),
        detail: optionalString(wb.detail, budget, 256),
      },
    ];
  });
  const total = finiteNumber(raw.total);
  return {
    ...base,
    title: optionalString(raw.title, budget, 256),
    ...(total !== undefined && total >= 0 ? { total } : {}),
    segments,
    workerBars,
    showLegend: defaultTrueFlag(raw.showLegend, raw.show_legend),
  };
}

function sanitizeStatusGridNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const rawChips = Array.isArray(raw.filterChips ?? raw.filter_chips)
    ? ((raw.filterChips ?? raw.filter_chips) as unknown[])
    : [];
  const filterChips = rawChips.slice(0, 32).flatMap((chip, idx) => {
    if (!isRecord(chip)) return [];
    return [
      {
        id: clampString(chip.id ?? `chip_${idx}`, budget, 128),
        label: clampString(chip.label ?? "", budget, 128),
        count: Math.max(0, Math.trunc(finiteNumber(chip.count, 0) ?? 0)),
        active: Boolean(chip.active),
        tone: sanitizeTone(chip.tone),
      },
    ];
  });
  const rawCells = Array.isArray(raw.cells) ? raw.cells : [];
  const cells = rawCells.slice(0, BRIDGE_LIMITS.maxArrayItems).flatMap((cell, idx) => {
    if (!isRecord(cell)) return [];
    return [
      {
        id: clampString(cell.id ?? `cell_${idx}`, budget, 128),
        shortLabel: clampString(
          cell.shortLabel ?? cell.short_label ?? cell.label ?? `#${idx + 1}`,
          budget,
          32,
        ),
        tooltip: clampString(cell.tooltip ?? "", budget, 256),
        state: clampString(cell.state ?? "pending", budget, 32).toLowerCase(),
        tone: sanitizeTone(cell.tone),
        group: optionalString(cell.group, budget, 64),
        actionId: optionalString(cell.actionId ?? cell.action_id, budget, 128),
      },
    ];
  });
  const columns = finiteNumber(raw.columns, 6) ?? 6;
  return {
    ...base,
    title: optionalString(raw.title, budget, 256),
    columns: Math.max(1, Math.min(16, Math.trunc(columns))),
    filterChips,
    cells,
    selectedCellId: optionalString(raw.selectedCellId ?? raw.selected_cell_id, budget, 128),
  };
}

function sanitizeStreamFeedNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const rawLines = Array.isArray(raw.lines) ? raw.lines : [];
  const lines = rawLines.slice(0, BRIDGE_LIMITS.maxStreamLines).flatMap((line, idx) => {
    if (!isRecord(line)) return [];
    const rawText = clampString(line.text ?? "", budget, 1024);
    const scrubbed = scrubSecretText(rawText, budget);
    const repeatCount = Math.max(
      1,
      Math.trunc(finiteNumber(line.repeatCount ?? line.repeat_count, 1) ?? 1),
    );
    return [
      {
        seq: Math.max(0, Math.trunc(finiteNumber(line.seq, idx) ?? idx)),
        gutterTag: optionalString(line.gutterTag ?? line.gutter_tag, budget, 32),
        kind: clampString(line.kind ?? "stdout", budget, 32).toLowerCase(),
        text: scrubbed.text,
        repeatCount,
        redacted: Boolean(line.redacted) || scrubbed.redacted,
      },
    ];
  });
  return {
    ...base,
    title: optionalString(raw.title, budget, 256),
    lines,
    droppedPrefixLines: Math.max(
      0,
      Math.trunc(finiteNumber(raw.droppedPrefixLines ?? raw.dropped_prefix_lines, 0) ?? 0),
    ),
    followTail: defaultTrueFlag(raw.followTail, raw.follow_tail),
    paused: Boolean(raw.paused),
    filterQuery: clampString(raw.filterQuery ?? raw.filter_query ?? "", budget, 256),
  };
}

function sanitizeChecklistGroups(raw: unknown, budget: BudgetState) {
  const rawGroups = Array.isArray(raw) ? raw : [];
  let totalItems = 0;
  const groups: Array<Record<string, unknown>> = [];
  for (let g = 0; g < Math.min(rawGroups.length, 64); g++) {
    const group = rawGroups[g];
    if (!isRecord(group)) continue;
    const rawItems = Array.isArray(group.items) ? group.items : [];
    const items: Array<Record<string, unknown>> = [];
    for (let i = 0; i < rawItems.length; i++) {
      if (++totalItems > BRIDGE_LIMITS.maxChecklistItems) break;
      const item = rawItems[i];
      if (!isRecord(item)) continue;
      items.push({
        id: clampString(item.id ?? `item_${g}_${i}`, budget, 128),
        label: clampString(item.label ?? "", budget, 256),
        detail: optionalString(item.detail, budget, 512),
        checked: Boolean(item.checked),
        status: clampString(
          item.status ?? (item.checked ? "done" : "pending"),
          budget,
          32,
        ).toLowerCase(),
        interactive: Boolean(item.interactive),
        actionId: optionalString(item.actionId ?? item.action_id, budget, 128),
      });
    }
    groups.push({
      id: clampString(group.id ?? `group_${g}`, budget, 128),
      title: clampString(group.title ?? "", budget, 256),
      expanded: group.expanded === undefined ? true : Boolean(group.expanded),
      completedCount: finiteNumber(group.completedCount ?? group.completed_count),
      totalCount: finiteNumber(group.totalCount ?? group.total_count),
      items,
    });
    if (totalItems >= BRIDGE_LIMITS.maxChecklistItems) break;
  }
  return groups;
}

function sanitizeChecklistTreeNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const groups = sanitizeChecklistGroups(raw.groups, budget);
  return {
    ...base,
    title: optionalString(raw.title, budget, 256),
    groups,
    searchable: raw.searchable === undefined ? true : Boolean(raw.searchable),
    searchQuery: clampString(raw.searchQuery ?? raw.search_query ?? "", budget, 256),
    showGroupProgress: defaultTrueFlag(raw.showGroupProgress, raw.show_group_progress),
  };
}

function sanitizeActionBarNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const rawActions = Array.isArray(raw.actions) ? raw.actions : [];
  const actions = rawActions.slice(0, BRIDGE_LIMITS.maxFormFields).flatMap((action) => {
    if (!isRecord(action)) return [];
    const confirm = sanitizeConfirmGate(action.confirm, budget);
    return [
      {
        actionId: clampString(action.actionId ?? action.action_id ?? "", budget, 128),
        label: clampString(action.label ?? "", budget, 128),
        icon: optionalString(action.icon, budget, 64),
        tone: sanitizeTone(action.tone),
        disabled: Boolean(action.disabled),
        disabledReason: optionalString(
          action.disabledReason ?? action.disabled_reason,
          budget,
          256,
        ),
        ...(confirm ? { confirm } : {}),
      },
    ];
  });
  return {
    ...base,
    actions,
    wrap: raw.wrap === undefined ? true : Boolean(raw.wrap),
  };
}

function sanitizeSliderControl(raw: Record<string, unknown>, budget: BudgetState) {
  const min = finiteNumber(raw.min, 0) ?? 0;
  const max = Math.max(min, finiteNumber(raw.max, 100) ?? 100);
  const step = Math.max(1e-6, finiteNumber(raw.step, 1) ?? 1);
  const val = Math.max(min, Math.min(max, finiteNumber(raw.value, min) ?? min));
  return {
    kind: "slider",
    value: val,
    min,
    max,
    step,
    unit: optionalString(raw.unit, budget, 32),
  };
}

function sanitizeNumberControl(raw: Record<string, unknown>, budget: BudgetState) {
  const min = finiteNumber(raw.min, 0) ?? 0;
  const max = Math.max(min, finiteNumber(raw.max, 1000) ?? 1000);
  const step = Math.max(1, Math.trunc(finiteNumber(raw.step, 1) ?? 1));
  const val = Math.max(min, Math.min(max, Math.trunc(finiteNumber(raw.value, min) ?? min)));
  return {
    kind: "number",
    value: val,
    min,
    max,
    step,
    unit: optionalString(raw.unit, budget, 32),
  };
}

function sanitizeFormControl(
  raw: Record<string, unknown>,
  budget: BudgetState,
): Record<string, unknown> {
  const controlKind = String(raw.kind ?? raw.type ?? "text").toLowerCase();
  if (controlKind === "toggle" || controlKind === "boolean" || controlKind === "switch") {
    return { kind: "toggle", value: Boolean(raw.value) };
  }
  if (controlKind === "slider") {
    return sanitizeSliderControl(raw, budget);
  }
  if (controlKind === "number" || controlKind === "integer") {
    return sanitizeNumberControl(raw, budget);
  }
  if (controlKind === "select") {
    return {
      kind: "select",
      value: clampString(raw.value ?? "", budget, 256),
      options: sanitizeSelectOptions(raw.options, budget),
    };
  }
  if (controlKind === "password") {
    // NEVER echo raw plaintext password values in snapshots.
    if (typeof raw.value === "string" && raw.value.length > 0) {
      budget.redacted = true;
    }
    return {
      kind: "password",
      placeholder: clampString(raw.placeholder ?? "Enter secret...", budget, 256),
      configured: Boolean(raw.configured),
      vaultNamespace: optionalString(raw.vaultNamespace ?? raw.vault_namespace, budget, 128),
      allowPeekWhileTyping: Boolean(raw.allowPeekWhileTyping ?? raw.allow_peek_while_typing),
    };
  }
  return {
    kind: "text",
    value: clampString(raw.value ?? "", budget),
    placeholder: clampString(raw.placeholder ?? "", budget, 256),
    mono: Boolean(raw.mono),
  };
}

function sanitizeControlFormNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const rawFields = Array.isArray(raw.fields) ? raw.fields : [];
  const fields = rawFields.slice(0, BRIDGE_LIMITS.maxFormFields).flatMap((field, idx) => {
    if (!isRecord(field)) return [];
    const rawControl = isRecord(field.control) ? field.control : field;
    const control = sanitizeFormControl(rawControl, budget);
    return [
      {
        fieldId: clampString(
          field.fieldId ?? field.field_id ?? field.id ?? `field_${idx}`,
          budget,
          128,
        ),
        label: clampString(field.label ?? "", budget, 256),
        description: optionalString(field.description, budget, 512),
        control,
        disabled: Boolean(field.disabled),
        validationError: optionalString(
          field.validationError ?? field.validation_error,
          budget,
          256,
        ),
      },
    ];
  });
  return {
    ...base,
    title: optionalString(raw.title, budget, 256),
    fields,
  };
}

function sanitizeCommandPreviewNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const rawArgs = Array.isArray(raw.args) ? raw.args : [];
  const args = rawArgs.slice(0, 128).map((arg) => {
    if (typeof arg === "string") {
      const scrubbed = scrubSecretText(clampString(arg, budget, 512), budget);
      return { text: scrubbed.text, redacted: scrubbed.redacted };
    }
    if (isRecord(arg)) {
      const isRedacted = Boolean(arg.redacted);
      if (isRedacted) {
        budget.redacted = true;
        return { text: "<REDACTED>", redacted: true };
      }
      const scrubbed = scrubSecretText(clampString(arg.text ?? "", budget, 512), budget);
      return { text: scrubbed.text, redacted: scrubbed.redacted };
    }
    return { text: "", redacted: false };
  });
  const rawLaunches = Array.isArray(raw.launchActions ?? raw.launch_actions)
    ? ((raw.launchActions ?? raw.launch_actions) as unknown[])
    : [];
  const launchActions = rawLaunches.slice(0, 16).flatMap((action) => {
    if (!isRecord(action)) return [];
    const confirm = sanitizeConfirmGate(action.confirm, budget);
    return [
      {
        actionId: clampString(action.actionId ?? action.action_id ?? "", budget, 128),
        label: clampString(action.label ?? "", budget, 128),
        tone: sanitizeTone(action.tone),
        ...(confirm ? { confirm } : {}),
      },
    ];
  });
  return {
    ...base,
    title: optionalString(raw.title, budget, 256),
    program: clampString(raw.program ?? "", budget, 256),
    args,
    cwdLabel: optionalString(raw.cwdLabel ?? raw.cwd_label, budget, 256),
    allowCopy: defaultTrueFlag(raw.allowCopy, raw.allow_copy),
    blockedReason: optionalString(raw.blockedReason ?? raw.blocked_reason, budget, 512),
    launchActions,
  };
}

function sanitizeSecretFieldNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  // Strictly strip any raw secret payload; never expose unrevealed secrets.
  if (
    raw.secret !== undefined ||
    raw.value !== undefined ||
    raw.plaintext !== undefined ||
    raw.rawValue !== undefined ||
    raw.token !== undefined
  ) {
    budget.redacted = true;
  }
  const rawMasked = clampString(
    raw.maskedPreview ?? raw.masked_preview ?? "••••••••••••",
    budget,
    128,
  );
  const maskedPreview = looksLikeRawSecret(rawMasked) ? "••••••••••••" : rawMasked;
  if (maskedPreview !== rawMasked) budget.redacted = true;
  const rawHandle = clampString(raw.vaultHandleRef ?? raw.vault_handle_ref ?? "", budget, 256);
  const vaultHandleRef = looksLikeRawSecret(rawHandle) ? "vault://redacted" : rawHandle;
  if (vaultHandleRef !== rawHandle) budget.redacted = true;
  // Only permit revealedText if explicitly flagged revealed AND non-empty,
  // and even then only when returned from an explicit authorized reveal action.
  return {
    ...base,
    label: clampString(raw.label ?? "Secret", budget, 256),
    vaultHandleRef,
    maskedPreview,
    allowCopy: defaultTrueFlag(raw.allowCopy, raw.allow_copy),
    allowReveal: Boolean(raw.allowReveal ?? raw.allow_reveal),
    requiredCapability: optionalString(
      raw.requiredCapability ?? raw.required_capability,
      budget,
      128,
    ),
    clipboardTtlMs: finiteNumber(raw.clipboardTtlMs ?? raw.clipboard_ttl_ms),
    copyActionId: optionalString(raw.copyActionId ?? raw.copy_action_id, budget, 128),
    revealActionId: optionalString(raw.revealActionId ?? raw.reveal_action_id, budget, 128),
  };
}

function sanitizeCountdownCodeNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  // Never expose raw unrevealed OTP digits unless explicitly authorized by host reveal.
  if (raw.code !== undefined || raw.otp !== undefined || raw.secret !== undefined) {
    budget.redacted = true;
  }
  const rawPlaceholder = clampString(
    raw.maskedPlaceholder ?? raw.masked_placeholder ?? "••• •••",
    budget,
    32,
  );
  const maskedPlaceholder = /\d{6,8}/.test(rawPlaceholder) ? "••• •••" : rawPlaceholder;
  if (maskedPlaceholder !== rawPlaceholder) budget.redacted = true;
  const periodMs = Math.max(
    1000,
    Math.trunc(finiteNumber(raw.periodMs ?? raw.period_ms, 30_000) ?? 30_000),
  );
  const expiresAtMs = Math.max(
    0,
    Math.trunc(finiteNumber(raw.expiresAtMs ?? raw.expires_at_ms, 0) ?? 0),
  );
  const digits = Math.max(6, Math.min(8, Math.trunc(finiteNumber(raw.digits, 6) ?? 6)));
  return {
    ...base,
    label: clampString(raw.label ?? "One-time code", budget, 256),
    vaultHandleRef: clampString(raw.vaultHandleRef ?? raw.vault_handle_ref ?? "", budget, 256),
    expiresAtMs,
    periodMs,
    digits,
    maskedPlaceholder,
    allowCopy: defaultTrueFlag(raw.allowCopy, raw.allow_copy),
    requiredCapability: optionalString(
      raw.requiredCapability ?? raw.required_capability,
      budget,
      128,
    ),
    tone: sanitizeTone(raw.tone),
  };
}

function sanitizeBadgeRowNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const rawBadges = Array.isArray(raw.badges) ? raw.badges : [];
  const badges = rawBadges.slice(0, BRIDGE_LIMITS.maxBadges).flatMap((badge, idx) => {
    if (!isRecord(badge)) return [];
    return [
      {
        id: clampString(badge.id ?? `badge_${idx}`, budget, 128),
        label: clampString(badge.label ?? badge.text ?? "", budget, 128),
        value: optionalString(badge.value, budget, 128),
        icon: optionalString(badge.icon, budget, 64),
        tone: sanitizeTone(badge.tone),
        tooltip: optionalString(badge.tooltip, budget, 256),
        actionId: optionalString(badge.actionId ?? badge.action_id, budget, 128),
      },
    ];
  });
  return {
    ...base,
    title: optionalString(raw.title, budget, 256),
    badges,
    wrap: raw.wrap === undefined ? true : Boolean(raw.wrap),
    compact: Boolean(raw.compact),
  };
}

function sanitizePlotNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const rawSeries = Array.isArray(raw.series) ? raw.series : [];
  const series = rawSeries.slice(0, BRIDGE_LIMITS.maxSeries).flatMap((s, idx) => {
    if (!isRecord(s)) return [];
    const rawPoints = Array.isArray(s.points) ? s.points : [];
    const points: Array<{ x: number; y: number; label?: string }> = [];
    for (let i = 0; i < Math.min(rawPoints.length, BRIDGE_LIMITS.maxPointsPerSeries); i++) {
      const p = rawPoints[i];
      if (!isRecord(p)) continue;
      const x = finiteNumber(p.x);
      const y = finiteNumber(p.y);
      if (x === undefined || y === undefined) continue;
      const label = optionalString(p.label, budget, 128);
      points.push({ x, y, ...(label ? { label } : {}) });
    }
    return [
      {
        id: clampString(s.id ?? `series_${idx}`, budget, 128),
        label: clampString(s.label ?? `Series ${idx + 1}`, budget, 128),
        points,
      },
    ];
  });
  const xAxis = isRecord(raw.xAxis ?? raw.x_axis)
    ? ((raw.xAxis ?? raw.x_axis) as Record<string, unknown>)
    : undefined;
  const yAxis = isRecord(raw.yAxis ?? raw.y_axis)
    ? ((raw.yAxis ?? raw.y_axis) as Record<string, unknown>)
    : undefined;
  return {
    ...base,
    title: optionalString(raw.title, budget, 256),
    subtitle: optionalString(raw.subtitle, budget, 256),
    xLabel: xAxis ? optionalString(xAxis.label, budget, 128) : undefined,
    yLabel: yAxis ? optionalString(yAxis.label, budget, 128) : undefined,
    showLegend: defaultTrueFlag(raw.showLegend, raw.show_legend),
    series,
  };
}

function sanitizeBarChartNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const categories = Array.isArray(raw.categories)
    ? raw.categories.slice(0, 64).map((c) => clampString(String(c ?? ""), budget, 128))
    : [];
  const rawSeries = Array.isArray(raw.series) ? raw.series : [];
  const series = rawSeries.slice(0, BRIDGE_LIMITS.maxSeries).flatMap((s, idx) => {
    if (!isRecord(s)) return [];
    const rawValues = Array.isArray(s.values) ? s.values : [];
    const values = rawValues.slice(0, 64).map((v) => finiteNumber(v, 0) ?? 0);
    return [
      {
        id: clampString(s.id ?? `series_${idx}`, budget, 128),
        label: clampString(s.label ?? `Series ${idx + 1}`, budget, 128),
        values,
      },
    ];
  });
  return {
    ...base,
    title: optionalString(raw.title, budget, 256),
    mode: optionalString(raw.mode, budget, 32) ?? "grouped",
    horizontal: Boolean(raw.horizontal),
    categories,
    series,
  };
}

function sanitizeHistogramNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const rawSamples = Array.isArray(raw.samples) ? raw.samples : [];
  const samples: number[] = [];
  for (let i = 0; i < Math.min(rawSamples.length, BRIDGE_LIMITS.maxPointsPerSeries); i++) {
    const v = finiteNumber(rawSamples[i]);
    if (v !== undefined) samples.push(v);
  }
  const binCount = finiteNumber(raw.binCount ?? raw.bin_count);
  const quantileMarkers = Array.isArray(raw.quantileMarkers ?? raw.quantile_markers)
    ? ((raw.quantileMarkers ?? raw.quantile_markers) as unknown[])
        .slice(0, 8)
        .map((q) => finiteNumber(q))
        .filter((q): q is number => q !== undefined && q >= 0 && q <= 100)
    : [];
  return {
    ...base,
    title: optionalString(raw.title, budget, 256),
    samples,
    ...(binCount !== undefined
      ? { binCount: Math.max(1, Math.min(32, Math.trunc(binCount))) }
      : {}),
    quantileMarkers,
  };
}

function sanitizeHeatmapNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const rowLabels = Array.isArray(raw.rowLabels ?? raw.row_labels)
    ? ((raw.rowLabels ?? raw.row_labels) as unknown[])
        .slice(0, 32)
        .map((l) => clampString(String(l ?? ""), budget, 64))
    : [];
  const colLabels = Array.isArray(raw.colLabels ?? raw.col_labels)
    ? ((raw.colLabels ?? raw.col_labels) as unknown[])
        .slice(0, 32)
        .map((l) => clampString(String(l ?? ""), budget, 64))
    : [];
  const rawValues = Array.isArray(raw.values) ? raw.values : [];
  const values = rawValues
    .slice(0, Math.min(1024, Math.max(1, rowLabels.length * colLabels.length || rawValues.length)))
    .map((v) => (v === null || v === undefined ? null : (finiteNumber(v) ?? null)));
  return {
    ...base,
    title: optionalString(raw.title, budget, 256),
    rowLabels,
    colLabels,
    values,
    scale: optionalString(raw.scale, budget, 32) ?? "sequential",
    showCellValues: Boolean(raw.showCellValues ?? raw.show_cell_values),
  };
}

function sanitizeSparklineNode(
  raw: Record<string, unknown>,
  base: BridgeUiNode,
  budget: BudgetState,
): BridgeUiNode {
  const normalized = sanitizeSparkline(raw, budget);
  return { ...base, ...(normalized ?? { kind: "sparkline", values: [] }) };
}

const NODE_SANITIZERS: ReadonlyMap<string, NodeSanitizer> = new Map<string, NodeSanitizer>([
  ["vstack", sanitizeContainerNode],
  ["hstack", sanitizeContainerNode],
  ["grid", sanitizeContainerNode],
  ["card", sanitizeContainerNode],
  ["section", sanitizeContainerNode],
  ["dialog", sanitizeDialogNode],
  ["pressable", sanitizePressableNode],
  ["text", sanitizeTextNode],
  ["heading", sanitizeTextNode],
  ["badge", sanitizeBadgeNode],
  ["pill", sanitizePillNode],
  ["button", sanitizeButtonNode],
  ["input", sanitizeInputNode],
  ["switch", sanitizeSwitchNode],
  ["select", sanitizeSelectNode],
  ["list", sanitizeListNode],
  ["copy", sanitizeCopyNode],
  ["divider", (_raw, base) => base],
  ["empty", sanitizeEmptyNode],
  ["icon", sanitizeIconNode],
  ["spinner", sanitizeSpinnerNode],
  ["metric_grid", sanitizeMetricGridNode],
  ["metric_card", sanitizeMetricCardNode],
  ["table", sanitizeDataTableNode],
  ["data_table", sanitizeDataTableNode],
  ["callout", sanitizeCalloutNode],
  ["key_value_grid", sanitizeKeyValueGridNode],
  ["stepper", sanitizeStepperNode],
  ["diff_strip", sanitizeDiffStripNode],
  ["split", sanitizeSplitNode],
  ["tabs", sanitizeTabsNode],
  ["segmented_progress", sanitizeSegmentedProgressNode],
  ["status_grid", sanitizeStatusGridNode],
  ["stream_feed", sanitizeStreamFeedNode],
  ["checklist_tree", sanitizeChecklistTreeNode],
  ["action_bar", sanitizeActionBarNode],
  ["control_form", sanitizeControlFormNode],
  ["command_preview", sanitizeCommandPreviewNode],
  ["secret_field", sanitizeSecretFieldNode],
  ["countdown_code", sanitizeCountdownCodeNode],
  ["badge_row", sanitizeBadgeRowNode],
  ["line_plot", sanitizePlotNode],
  ["scatter_plot", sanitizePlotNode],
  ["bar_chart", sanitizeBarChartNode],
  ["histogram", sanitizeHistogramNode],
  ["heatmap", sanitizeHeatmapNode],
  ["sparkline", sanitizeSparklineNode],
]);

function readRawKind(raw: Record<string, unknown>): string {
  if (typeof raw.kind === "string") return raw.kind;
  return typeof raw.type === "string" ? raw.type : "";
}

export function sanitizeNode(raw: unknown, depth: number, budget: BudgetState): BridgeUiNode {
  if (depth > BRIDGE_LIMITS.maxDepth) {
    throw new Error(`UI bridge tree exceeds max depth (${BRIDGE_LIMITS.maxDepth})`);
  }
  if (++budget.nodes > BRIDGE_LIMITS.maxNodes) {
    throw new Error(`UI bridge tree exceeds max nodes (${BRIDGE_LIMITS.maxNodes})`);
  }
  if (!isRecord(raw)) {
    return { kind: "unsupported", rawKind: typeof raw };
  }
  const rawKindValue = readRawKind(raw);
  if (!rawKindValue) {
    return { kind: "unsupported", rawKind: "unknown" };
  }
  const { kind, known } = canonicalKind(rawKindValue);
  const id = optionalString(raw.id, budget, 128);
  const style = sanitizeStyle(raw.style, budget);
  const base: BridgeUiNode = {
    kind,
    ...(id ? { id } : {}),
    ...(style ? { style } : {}),
  };

  const sanitizer = NODE_SANITIZERS.get(kind);
  if (!known || !sanitizer) {
    return {
      ...base,
      kind: "unsupported",
      rawKind: clampString(rawKindValue, budget, 128),
    };
  }

  return sanitizer(raw, base, budget, depth);
}

export function sanitizeEffects(rawEffects: unknown, budget: BudgetState): BridgeEffect[] {
  if (!Array.isArray(rawEffects)) return [];
  const out: BridgeEffect[] = [];
  for (const item of rawEffects.slice(0, BRIDGE_LIMITS.maxEffects)) {
    if (!isRecord(item) || typeof item.kind !== "string") continue;
    if (item.kind === "copy" && typeof item.text === "string") {
      const scrubbed = scrubSecretText(clampString(item.text, budget, 2048), budget);
      out.push({ kind: "copy", text: scrubbed.text });
    } else if (item.kind === "toast" && typeof item.message === "string") {
      out.push({
        kind: "toast",
        message: clampString(item.message, budget, 512),
        variant: optionalString(item.variant, budget, 32) ?? "info",
      });
    } else if (item.kind === "openScreen" && typeof item.screenId === "string") {
      out.push({ kind: "openScreen", screenId: clampString(item.screenId, budget, 128) });
    } else if (item.kind === "openUrl" && typeof item.url === "string") {
      const url = clampString(item.url, budget, 1024);
      if (/^https?:\/\//i.test(url)) {
        out.push({ kind: "openUrl", url });
      }
    }
  }
  return out;
}

interface BridgePayloadContext {
  fallbackScreenId: string;
  fallbackTitle: string;
  requestedScreenId: string | undefined;
  extraEffects: BridgeEffect[];
}

function sanitizeElementDocument(
  raw: Record<string, unknown>,
  context: BridgePayloadContext,
  budget: BudgetState,
): BridgeRenderResponse {
  const { fallbackScreenId, fallbackTitle, requestedScreenId, extraEffects } = context;
  const title = clampString(raw.title ?? fallbackTitle, budget, 256);
  const id = clampString(requestedScreenId ?? fallbackScreenId, budget, 128);
  const tree = sanitizeNode(raw.root, 0, budget);
  const revision = Math.max(0, Math.trunc(finiteNumber(raw.revision, 1) ?? 1));
  const streamCursor = finiteNumber(raw.streamCursor ?? raw.stream_cursor);
  const effects = [...extraEffects, ...sanitizeEffects(raw.effects, budget)];
  return {
    schema: UI_ELEMENTS_SCHEMA_V1,
    revision,
    gen: revision,
    ...(streamCursor !== undefined ? { streamCursor: Math.max(0, Math.trunc(streamCursor)) } : {}),
    screen: { id, title, tree },
    screens: [{ id, title }],
    effects,
    ...(budget.redacted ? { redacted: true } : {}),
  };
}

function sanitizeScreenList(
  raw: Record<string, unknown>,
  rawScreens: unknown[],
  context: BridgePayloadContext,
  budget: BudgetState,
): BridgeRenderResponse {
  const { fallbackScreenId, fallbackTitle, requestedScreenId, extraEffects } = context;
  const screenSummaries: Array<{ id: string; title: string }> = [];
  const parsedScreens: BridgeScreenSnapshot[] = [];
  for (const s of rawScreens.slice(0, 16)) {
    if (!isRecord(s)) continue;
    const id = clampString(s.id ?? fallbackScreenId, budget, 128);
    const title = clampString(s.title ?? fallbackTitle, budget, 256);
    screenSummaries.push({ id, title });
    const treeSource =
      isRecord(s.document) && s.document.root !== undefined ? s.document.root : s.tree;
    parsedScreens.push({
      id,
      title,
      tree: sanitizeNode(treeSource, 0, budget),
    });
  }
  if (parsedScreens.length === 0) {
    throw new Error("UI bridge payload contained no valid screens");
  }
  const selected =
    (requestedScreenId ? parsedScreens.find((s) => s.id === requestedScreenId) : undefined) ??
    parsedScreens[0]!;
  const gen = Math.max(0, Math.trunc(finiteNumber(raw.gen ?? raw.revision, 1) ?? 1));
  const effects = [...extraEffects, ...sanitizeEffects(raw.effects, budget)];
  return {
    schema: UI_ELEMENTS_SCHEMA_V1,
    revision: gen,
    gen,
    screen: selected,
    screens: screenSummaries,
    effects,
    ...(budget.redacted ? { redacted: true } : {}),
  };
}

function sanitizeDirectScreen(
  raw: Record<string, unknown>,
  context: BridgePayloadContext,
  budget: BudgetState,
): BridgeRenderResponse {
  const { fallbackScreenId, fallbackTitle, requestedScreenId, extraEffects } = context;
  const id = clampString(raw.id ?? requestedScreenId ?? fallbackScreenId, budget, 128);
  const title = clampString(raw.title ?? fallbackTitle, budget, 256);
  const tree = sanitizeNode(raw.tree ?? raw, 0, budget);
  const gen = Math.max(0, Math.trunc(finiteNumber(raw.revision ?? raw.gen, 1) ?? 1));
  const effects = [...extraEffects, ...sanitizeEffects(raw.effects, budget)];
  return {
    schema: UI_ELEMENTS_SCHEMA_V1,
    revision: gen,
    gen,
    screen: { id, title, tree },
    screens: [{ id, title }],
    effects,
    ...(budget.redacted ? { redacted: true } : {}),
  };
}

export function sanitizeBridgePayload(
  raw: unknown,
  fallbackScreenId: string,
  fallbackTitle: string,
  requestedScreenId?: string,
  extraEffects: BridgeEffect[] = [],
): BridgeRenderResponse {
  const rawJson = JSON.stringify(raw);
  if (rawJson && Buffer.byteLength(rawJson, "utf8") > BRIDGE_LIMITS.maxRawBytes) {
    throw new Error(`UI bridge payload exceeds max size (${BRIDGE_LIMITS.maxRawBytes} bytes)`);
  }
  const budget: BudgetState = { nodes: 0, stringBytes: 0, redacted: false };
  const context = { fallbackScreenId, fallbackTitle, requestedScreenId, extraEffects };

  // Case 1: hexu.ui.elements@1 ElementDocument ({ schema: "hexu.ui.elements@1", revision, root, title? })
  if (isRecord(raw) && raw.schema === UI_ELEMENTS_SCHEMA_V1 && raw.root !== undefined) {
    return sanitizeElementDocument(raw, context, budget);
  }

  // Case 2: WASM UI / AOT reply ({ gen, screens: [{ id, title, tree }], effects? })
  if (isRecord(raw) && Array.isArray(raw.screens) && raw.screens.length > 0) {
    return sanitizeScreenList(raw, raw.screens, context, budget);
  }

  // Case 3: Direct screen or node object ({ tree } or { kind/type })
  if (
    isRecord(raw) &&
    (raw.tree !== undefined || raw.kind !== undefined || raw.type !== undefined)
  ) {
    return sanitizeDirectScreen(raw, context, budget);
  }

  throw new Error("Invalid UI bridge render output");
}
