import {
  UI_BRIDGE_ACTION_METHOD,
  UI_BRIDGE_RENDER_METHOD,
  type BridgeMetadata,
} from "./types.js";

const BRIDGE_RENDERER_BODY = String.raw`
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

var React = require("react");
var RN = require("react-native");
var pluginSdk = require("@getpaseo/plugin");
var pluginClient = require("@getpaseo/plugin/client");
var zod = require("zod");

var h = React.createElement;
var View = RN.View;
var Text = RN.Text;
var Pressable = RN.Pressable;
var TextInput = RN.TextInput;
var Switch = RN.Switch;
var ScrollView = RN.ScrollView;

var z = zod.z || zod;
var renderRpc = pluginSdk.defineRpc({
  name: ${JSON.stringify(UI_BRIDGE_RENDER_METHOD)},
  input: z.any(),
  output: z.any(),
});
var actionRpc = pluginSdk.defineRpc({
  name: ${JSON.stringify(UI_BRIDGE_ACTION_METHOD)},
  input: z.any(),
  output: z.any(),
});

var SERIES_PALETTE = [
  "#2563eb",
  "#16a34a",
  "#ea580c",
  "#9333ea",
  "#0891b2",
  "#dc2626",
  "#ca8a04",
  "#4f46e5",
];

function getColors(theme) {
  var c = (theme && theme.colors) || {};
  return {
    surface0: c.surface0 || "#111318",
    surface1: c.surface1 || "#1a1d24",
    surface2: c.surface2 || "#232732",
    border: c.border || "#2f3542",
    foreground: c.foreground || "#f4f6fa",
    foregroundMuted: c.foregroundMuted || "#9aa3b2",
    accent: c.accent || "#3b82f6",
    accentForeground: c.accentForeground || "#ffffff",
    statusSuccess: c.statusSuccess || "#22c55e",
    statusWarning: c.statusWarning || "#eab308",
    statusDanger: c.statusDanger || "#ef4444",
  };
}

function toneColor(tone, colors) {
  if (tone === "accent" || tone === "info") return colors.accent;
  if (tone === "success" || tone === "pass" || tone === "done") return colors.statusSuccess;
  if (tone === "warning" || tone === "conflict" || tone === "running") return colors.statusWarning;
  if (tone === "danger" || tone === "fail" || tone === "failed" || tone === "timeout" || tone === "error") {
    return colors.statusDanger;
  }
  if (tone === "muted" || tone === "skipped") return colors.foregroundMuted;
  return colors.foreground;
}

function tryCopyText(text) {
  try {
    if (RN.Clipboard && typeof RN.Clipboard.setString === "function") {
      RN.Clipboard.setString(text);
      return true;
    }
  } catch (_e) {}
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_e) {}
  return false;
}

function nextMutationId(counterRef) {
  counterRef.current += 1;
  return "rn_" + String(Date.now()) + "_" + String(counterRef.current);
}

function collectInputDefaults(node, out) {
  if (!node || typeof node !== "object") return;
  if (node.kind === "input" && typeof node.inputId === "string" && node.inputId) {
    out[node.inputId] = typeof node.value === "string" ? node.value : "";
  }
  if (Array.isArray(node.children)) {
    for (var i = 0; i < node.children.length; i++) collectInputDefaults(node.children[i], out);
  }
  if (Array.isArray(node.tabs)) {
    for (var t = 0; t < node.tabs.length; t++) {
      if (node.tabs[t] && node.tabs[t].content) collectInputDefaults(node.tabs[t].content, out);
    }
  }
}

function fmtNum(n) {
  if (typeof n !== "number" || !isFinite(n)) return "0";
  if (Math.abs(n) >= 1000) return String(Math.round(n));
  if (Math.abs(n - Math.round(n)) < 1e-6) return String(Math.round(n));
  return n.toFixed(2);
}

function computePercentile(sorted, p) {
  if (!sorted.length) return 0;
  var idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * (sorted.length - 1))));
  return sorted[idx];
}

function createBridgeScreenComponent(config, screenMeta) {
  var subContract = config.subscriptionMethod
    ? pluginSdk.defineSubscription({
        name: config.subscriptionMethod,
        input: z.any(),
        event: z.any(),
      })
    : null;

  function BridgeSubscriptionBridge(props) {
    pluginClient.useSubscription(
      subContract,
      { screenId: screenMeta.rawId },
      function () {
        props.onRefresh();
      }
    );
    return null;
  }

  return function HexuBridgeScreen(props) {
    var colors = getColors(props.theme);
    var compact = Boolean(props.layout && props.layout.compact);
    var callRender = pluginClient.useRpc(renderRpc);
    var callAction = pluginClient.useRpc(actionRpc);

    var sessionIdRef = React.useRef("rn_" + screenMeta.id + "_" + String(Math.floor(Math.random() * 1e9)));
    var mutCounterRef = React.useRef(0);
    var mountedRef = React.useRef(true);

    var stateTuple = React.useState(null);
    var snapshot = stateTuple[0];
    var setSnapshot = stateTuple[1];

    var loadingTuple = React.useState(true);
    var loading = loadingTuple[0];
    var setLoading = loadingTuple[1];

    var busyTuple = React.useState(false);
    var busy = busyTuple[0];
    var setBusy = busyTuple[1];

    var errorTuple = React.useState(null);
    var errorMsg = errorTuple[0];
    var setErrorMsg = errorTuple[1];

    var toastTuple = React.useState(null);
    var toastMsg = toastTuple[0];
    var setToastMsg = toastTuple[1];

    var draftsTuple = React.useState({});
    var drafts = draftsTuple[0];
    var setDrafts = draftsTuple[1];

    var armedTuple = React.useState(null);
    var armedAction = armedTuple[0];
    var setArmedAction = armedTuple[1];

    var localTabsTuple = React.useState({});
    var localTabs = localTabsTuple[0];
    var setLocalTabs = localTabsTuple[1];

    var localFilterTuple = React.useState({});
    var localFilters = localFilterTuple[0];
    var setLocalFilters = localFilterTuple[1];

    var localCollapsedTuple = React.useState({});
    var localCollapsed = localCollapsedTuple[0];
    var setLocalCollapsed = localCollapsedTuple[1];

    var localPasswordsTuple = React.useState({});
    var localPasswords = localPasswordsTuple[0];
    var setLocalPasswords = localPasswordsTuple[1];

    var applyResponse = React.useCallback(function (res) {
      if (!mountedRef.current || !res) return;
      setSnapshot(res);
      setErrorMsg(null);
      var nextDrafts = {};
      if (res.screen && res.screen.tree) {
        collectInputDefaults(res.screen.tree, nextDrafts);
      }
      setDrafts(nextDrafts);
      var effects = Array.isArray(res.effects) ? res.effects : [];
      for (var i = 0; i < effects.length; i++) {
        var eff = effects[i];
        if (!eff || typeof eff !== "object") continue;
        if (eff.kind === "copy" && typeof eff.text === "string") {
          var ok = tryCopyText(eff.text);
          setToastMsg(ok ? "Copied to clipboard" : "Value ready to copy: " + eff.text);
        } else if (eff.kind === "toast" && typeof eff.message === "string") {
          setToastMsg(eff.message);
        } else if (eff.kind === "openScreen" && typeof eff.screenId === "string" && typeof props.openScreen === "function") {
          props.openScreen({ screenId: eff.screenId });
        } else if (eff.kind === "openUrl" && typeof eff.url === "string" && typeof pluginClient.openExternalUrl === "function") {
          pluginClient.openExternalUrl(eff.url);
        }
      }
    }, [props.openScreen]);

    var loadScreen = React.useCallback(function () {
      setLoading(true);
      callRender({
        screenId: screenMeta.rawId,
        sessionId: sessionIdRef.current,
        params: props.params || {},
      }).then(
        function (res) {
          if (!mountedRef.current) return;
          applyResponse(res);
          setLoading(false);
        },
        function (err) {
          if (!mountedRef.current) return;
          setErrorMsg(err && err.message ? String(err.message) : "Failed to load screen");
          setLoading(false);
        }
      );
    }, [callRender, applyResponse]);

    React.useEffect(function () {
      mountedRef.current = true;
      loadScreen();
      return function () {
        mountedRef.current = false;
      };
    }, [loadScreen]);

    var sendAction = React.useCallback(function (event, extraOptions) {
      if (busy) return;
      setBusy(true);
      var opts = extraOptions || {};
      var payload = {
        screenId: screenMeta.rawId,
        sessionId: sessionIdRef.current,
        baseRevision: snapshot ? snapshot.revision : 0,
        clientMutationId: nextMutationId(mutCounterRef),
        drafts: opts.includeDrafts ? drafts : undefined,
        event: Object.assign(
          { gen: snapshot ? snapshot.gen : 1 },
          event
        ),
      };
      callAction(payload).then(
        function (res) {
          if (!mountedRef.current) return;
          applyResponse(res);
          setBusy(false);
        },
        function (err) {
          if (!mountedRef.current) return;
          setErrorMsg(err && err.message ? String(err.message) : "Action failed");
          setBusy(false);
        }
      );
    }, [busy, callAction, snapshot, drafts, applyResponse]);

    function renderButton(label, onPress, opts) {
      var o = opts || {};
      var disabled = Boolean(o.disabled || busy);
      var accentBg = o.tone === "danger"
        ? colors.statusDanger
        : o.tone === "success"
          ? colors.statusSuccess
          : o.tone === "warning"
            ? colors.statusWarning
            : o.primary
              ? colors.accent
              : colors.surface2;
      var textCol = o.primary || o.tone === "danger" || o.tone === "success"
        ? colors.accentForeground
        : colors.foreground;
      return h(
        Pressable,
        {
          key: o.key,
          disabled: disabled,
          onPress: disabled ? undefined : onPress,
          accessibilityRole: "button",
          style: {
            backgroundColor: accentBg,
            borderColor: colors.border,
            borderWidth: 1,
            borderRadius: 8,
            paddingHorizontal: 12,
            paddingVertical: 8,
            opacity: disabled ? 0.5 : 1,
          },
        },
        h(Text, { style: { color: textCol, fontWeight: "600", fontSize: 13 } }, label)
      );
    }

    function renderSparklineBars(values, keyPrefix) {
      var arr = Array.isArray(values) ? values.slice(-24) : [];
      if (!arr.length) return h(Text, { style: { color: colors.foregroundMuted, fontSize: 12 } }, "No samples");
      var min = arr[0];
      var max = arr[0];
      for (var i = 1; i < arr.length; i++) {
        if (arr[i] < min) min = arr[i];
        if (arr[i] > max) max = arr[i];
      }
      var span = max - min || 1;
      return h(
        View,
        {
          style: {
            flexDirection: "row",
            alignItems: "flex-end",
            height: 36,
            gap: 2,
            paddingTop: 4,
          },
        },
        arr.map(function (v, idx) {
          var pct = Math.max(12, Math.round(((v - min) / span) * 100));
          return h(View, {
            key: keyPrefix + "_sp_" + idx,
            style: {
              flex: 1,
              height: pct + "%",
              backgroundColor: colors.accent,
              borderRadius: 2,
              minWidth: 3,
            },
          });
        })
      );
    }

    function renderNode(node, key) {
      if (!node || typeof node !== "object") return null;
      var k = node.kind;

      if (k === "vstack" || k === "section") {
        var children = Array.isArray(node.children) ? node.children : [];
        return h(
          View,
          { key: key, style: { gap: 10, paddingVertical: k === "section" ? 6 : 0 } },
          node.title
            ? h(Text, { style: { color: colors.foreground, fontWeight: "700", fontSize: 15 } }, node.title)
            : null,
          node.subtitle
            ? h(Text, { style: { color: colors.foregroundMuted, fontSize: 12 } }, node.subtitle)
            : null,
          children.map(function (child, i) {
            return renderNode(child, key + "_" + i);
          })
        );
      }

      if (k === "hstack") {
        var hChildren = Array.isArray(node.children) ? node.children : [];
        return h(
          View,
          {
            key: key,
            style: {
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 8,
            },
          },
          hChildren.map(function (child, i) {
            return renderNode(child, key + "_" + i);
          })
        );
      }

      if (k === "grid") {
        var gChildren = Array.isArray(node.children) ? node.children : [];
        return h(
          View,
          {
            key: key,
            style: {
              flexDirection: compact ? "column" : "row",
              flexWrap: "wrap",
              gap: 10,
            },
          },
          gChildren.map(function (child, i) {
            return h(
              View,
              { key: key + "_g_" + i, style: compact ? { width: "100%" } : { flex: 1, minWidth: 160 } },
              renderNode(child, key + "_" + i)
            );
          })
        );
      }

      if (k === "card" || k === "dialog") {
        var cChildren = Array.isArray(node.children) ? node.children : [];
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 12,
              gap: 8,
            },
          },
          node.title
            ? h(
                View,
                { style: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" } },
                h(Text, { style: { color: colors.foreground, fontWeight: "700", fontSize: 15 } }, node.title),
                k === "dialog" && node.closeId
                  ? renderButton("Close", function () {
                      sendAction({ kind: "press", id: node.closeId }, { includeDrafts: true });
                    }, { key: key + "_close" })
                  : null
              )
            : null,
          cChildren.map(function (child, i) {
            return renderNode(child, key + "_" + i);
          })
        );
      }

      if (k === "pressable") {
        var pChildren = Array.isArray(node.children) ? node.children : [];
        return h(
          Pressable,
          {
            key: key,
            disabled: Boolean(node.disabled || busy),
            onPress: function () {
              if (node.actionId) sendAction({ kind: "press", id: node.actionId }, { includeDrafts: true });
            },
            style: { opacity: node.disabled ? 0.5 : 1 },
          },
          pChildren.map(function (child, i) {
            return renderNode(child, key + "_" + i);
          })
        );
      }

      if (k === "text" || k === "heading") {
        var fontSize = k === "heading" ? (node.level === 1 ? 20 : node.level === 2 ? 17 : 15) : 14;
        var textColor = node.muted ? colors.foregroundMuted : colors.foreground;
        if (Array.isArray(node.runs) && node.runs.length > 0) {
          return h(
            Text,
            { key: key, selectable: Boolean(node.selectable), style: { color: textColor, fontSize: fontSize } },
            node.runs.map(function (r, idx) {
              return h(
                Text,
                {
                  key: key + "_r_" + idx,
                  style: {
                    fontWeight: r.bold ? "700" : "400",
                    color: r.color || textColor,
                  },
                },
                r.text
              );
            })
          );
        }
        return h(
          Text,
          {
            key: key,
            selectable: Boolean(node.selectable),
            style: {
              color: textColor,
              fontSize: fontSize,
              fontWeight: node.bold || k === "heading" ? "700" : "400",
              fontFamily: node.mono ? "monospace" : undefined,
            },
          },
          String(node.text || "")
        );
      }

      if (k === "badge" || k === "pill") {
        var bText = k === "badge" ? node.text : node.label;
        var bColor = toneColor(node.tone, colors);
        var inner = h(
          View,
          {
            style: {
              backgroundColor: node.active ? colors.accent : colors.surface2,
              borderColor: bColor,
              borderWidth: 1,
              borderRadius: 999,
              paddingHorizontal: 10,
              paddingVertical: 4,
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
            },
          },
          h(
            Text,
            {
              style: {
                color: node.active ? colors.accentForeground : bColor,
                fontSize: 12,
                fontWeight: "600",
              },
            },
            String(bText || "")
          ),
          node.badge
            ? h(Text, { style: { color: colors.foregroundMuted, fontSize: 11 } }, "(" + node.badge + ")")
            : null
        );
        if (node.actionId) {
          return h(
            Pressable,
            {
              key: key,
              disabled: Boolean(node.disabled || busy),
              onPress: function () {
                sendAction({ kind: "press", id: node.actionId }, { includeDrafts: true });
              },
            },
            inner
          );
        }
        return h(View, { key: key, style: { alignSelf: "flex-start" } }, inner);
      }

      if (k === "button") {
        return renderButton(
          String(node.label || "Action"),
          function () {
            if (node.actionId) sendAction({ kind: "press", id: node.actionId }, { includeDrafts: true });
          },
          { key: key, disabled: Boolean(node.disabled), tone: node.tone, primary: node.tone === "accent" }
        );
      }

      if (k === "input") {
        var inputId = node.inputId || key;
        var val = Object.prototype.hasOwnProperty.call(drafts, inputId) ? drafts[inputId] : String(node.value || "");
        return h(
          View,
          { key: key, style: { gap: 4 } },
          node.label ? h(Text, { style: { color: colors.foreground, fontWeight: "600", fontSize: 13 } }, node.label) : null,
          h(TextInput, {
            value: val,
            placeholder: String(node.placeholder || ""),
            placeholderTextColor: colors.foregroundMuted,
            multiline: Boolean(node.multiline),
            editable: node.editable !== false && !busy,
            onChangeText: function (next) {
              setDrafts(function (prev) {
                var copy = Object.assign({}, prev);
                copy[inputId] = next;
                return copy;
              });
            },
            style: {
              backgroundColor: colors.surface1,
              color: colors.foreground,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 8,
              paddingHorizontal: 10,
              paddingVertical: 8,
              minHeight: node.multiline ? 76 : 40,
              textAlignVertical: node.multiline ? "top" : "center",
              fontSize: 13,
            },
          })
        );
      }

      if (k === "switch") {
        return h(
          View,
          {
            key: key,
            style: {
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "center",
              paddingVertical: 4,
              gap: 8,
            },
          },
          h(Text, { style: { color: colors.foreground, fontSize: 14, flex: 1 } }, String(node.label || "")),
          h(Switch, {
            value: Boolean(node.value),
            disabled: Boolean(node.disabled || busy),
            onValueChange: function (nextVal) {
              sendAction({
                kind: "press",
                id: node.actionId || node.id || key,
                value: nextVal,
              });
            },
          })
        );
      }

      if (k === "select") {
        var opts = Array.isArray(node.options) ? node.options : [];
        return h(
          View,
          { key: key, style: { gap: 6 } },
          node.label ? h(Text, { style: { color: colors.foreground, fontWeight: "600", fontSize: 13 } }, node.label) : null,
          h(
            View,
            { style: { flexDirection: "row", flexWrap: "wrap", gap: 6 } },
            opts.map(function (opt, idx) {
              var selected = opt.value === node.value;
              return h(
                Pressable,
                {
                  key: key + "_opt_" + idx,
                  disabled: Boolean(node.disabled || busy),
                  onPress: function () {
                    sendAction({
                      kind: opt.actionId ? "press" : "select",
                      id: opt.actionId || node.id || key,
                      value: opt.value,
                    });
                  },
                  style: {
                    backgroundColor: selected ? colors.accent : colors.surface2,
                    borderColor: colors.border,
                    borderWidth: 1,
                    borderRadius: 8,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                  },
                },
                h(
                  Text,
                  { style: { color: selected ? colors.accentForeground : colors.foreground, fontSize: 12, fontWeight: "600" } },
                  opt.label
                )
              );
            })
          )
        );
      }

      if (k === "list") {
        var items = Array.isArray(node.items) ? node.items : [];
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 10,
              gap: 6,
            },
          },
          node.title ? h(Text, { style: { color: colors.foreground, fontWeight: "700", fontSize: 14 } }, node.title) : null,
          items.map(function (item, idx) {
            var row = h(
              View,
              {
                style: {
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: "center",
                  paddingVertical: 6,
                  borderTopWidth: idx === 0 ? 0 : 1,
                  borderTopColor: colors.border,
                  gap: 8,
                },
              },
              h(
                View,
                { style: { flex: 1 } },
                h(Text, { style: { color: colors.foreground, fontSize: 13, fontWeight: "600" } }, item.label),
                item.detail ? h(Text, { style: { color: colors.foregroundMuted, fontSize: 12 } }, item.detail) : null
              ),
              item.badge
                ? h(Text, { style: { color: toneColor(item.tone, colors), fontSize: 12, fontWeight: "600" } }, item.badge)
                : null
            );
            return item.actionId
              ? h(Pressable, { key: key + "_li_" + idx, onPress: function () { sendAction({ kind: "press", id: item.actionId }); } }, row)
              : h(View, { key: key + "_li_" + idx }, row);
          })
        );
      }

      if (k === "copy") {
        return h(
          View,
          {
            key: key,
            style: {
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 8,
              padding: 10,
              gap: 8,
            },
          },
          h(
            View,
            { style: { flex: 1 } },
            node.label ? h(Text, { style: { color: colors.foregroundMuted, fontSize: 11 } }, node.label) : null,
            h(Text, { selectable: true, style: { color: colors.foreground, fontFamily: "monospace", fontSize: 12 } }, String(node.value || ""))
          ),
          renderButton("Copy", function () {
            if (node.actionId) {
              sendAction({ kind: "press", id: node.actionId });
            } else {
              var copied = tryCopyText(String(node.value || ""));
              setToastMsg(copied ? "Copied to clipboard" : "Copied");
            }
          }, { key: key + "_cp" })
        );
      }

      if (k === "divider") {
        return h(View, { key: key, style: { height: 1, backgroundColor: colors.border, marginVertical: 4 } });
      }

      if (k === "empty") {
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 16,
              alignItems: "center",
              gap: 4,
            },
          },
          h(Text, { style: { color: colors.foreground, fontWeight: "600", fontSize: 14 } }, String(node.title || "Empty")),
          node.description ? h(Text, { style: { color: colors.foregroundMuted, fontSize: 12 } }, node.description) : null
        );
      }

      if (k === "icon") {
        return h(Text, { key: key, style: { color: colors.foregroundMuted, fontSize: 12 } }, "[" + String(node.name || "icon") + "]");
      }

      if (k === "spinner") {
        return h(Text, { key: key, style: { color: colors.foregroundMuted, fontSize: 12 } }, node.label || "Loading...");
      }

      if (k === "metric_grid") {
        var mItems = Array.isArray(node.items) ? node.items : [];
        return h(
          View,
          { key: key, style: { gap: 8 } },
          node.title ? h(Text, { style: { color: colors.foreground, fontWeight: "700", fontSize: 14 } }, node.title) : null,
          h(
            View,
            { style: { flexDirection: "row", flexWrap: "wrap", gap: 8 } },
            mItems.map(function (item, idx) {
              return h(
                View,
                { key: key + "_mg_" + idx, style: { flex: 1, minWidth: compact ? 130 : 160 } },
                renderNode(item, key + "_m_" + idx)
              );
            })
          )
        );
      }

      if (k === "metric_card") {
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 12,
              gap: 4,
            },
          },
          h(Text, { style: { color: colors.foregroundMuted, fontSize: 12 } }, String(node.label || "")),
          h(
            View,
            { style: { flexDirection: "row", alignItems: "baseline", gap: 6, flexWrap: "wrap" } },
            h(Text, { style: { color: colors.foreground, fontSize: 20, fontWeight: "700" } }, String(node.value || "")),
            node.unit ? h(Text, { style: { color: colors.foregroundMuted, fontSize: 12 } }, node.unit) : null,
            node.deltaLabel
              ? h(Text, { style: { color: toneColor(node.deltaTone, colors), fontSize: 12, fontWeight: "600" } }, node.deltaLabel)
              : null
          ),
          node.detail ? h(Text, { style: { color: colors.foregroundMuted, fontSize: 11 } }, node.detail) : null,
          typeof node.meterRatio === "number"
            ? h(
                View,
                { style: { height: 6, backgroundColor: colors.surface2, borderRadius: 3, overflow: "hidden", marginTop: 4 } },
                h(View, {
                  style: {
                    width: Math.round(Math.max(0, Math.min(1, node.meterRatio)) * 100) + "%",
                    height: "100%",
                    backgroundColor: colors.accent,
                  },
                })
              )
            : null,
          node.sparkline ? renderSparklineBars(node.sparkline.values, key) : null
        );
      }

      if (k === "data_table") {
        var cols = Array.isArray(node.columns) ? node.columns : [];
        var rows = Array.isArray(node.rows) ? node.rows : [];
        var tFilterKey = node.id || key;
        var tQuery = Object.prototype.hasOwnProperty.call(localFilters, tFilterKey)
          ? localFilters[tFilterKey]
          : String(node.filterQuery || "");
        var qLower = tQuery.trim().toLowerCase();
        var filteredRows = qLower
          ? rows.filter(function (row) {
              var cells = Array.isArray(row.cells) ? row.cells : [];
              for (var c = 0; c < cells.length; c++) {
                var txt = String((cells[c] && (cells[c].text || cells[c].display || cells[c].label)) || "").toLowerCase();
                if (txt.indexOf(qLower) !== -1) return true;
              }
              return false;
            })
          : rows;
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 10,
              gap: 8,
            },
          },
          node.title ? h(Text, { style: { color: colors.foreground, fontWeight: "700", fontSize: 14 } }, node.title) : null,
          node.filterable
            ? h(TextInput, {
                value: tQuery,
                placeholder: "Filter table...",
                placeholderTextColor: colors.foregroundMuted,
                onChangeText: function (next) {
                  setLocalFilters(function (prev) {
                    var copy = Object.assign({}, prev);
                    copy[tFilterKey] = next;
                    return copy;
                  });
                },
                style: {
                  backgroundColor: colors.surface0,
                  color: colors.foreground,
                  borderColor: colors.border,
                  borderWidth: 1,
                  borderRadius: 6,
                  paddingHorizontal: 8,
                  paddingVertical: 6,
                  fontSize: 12,
                },
              })
            : null,
          h(
            ScrollView,
            { horizontal: true },
            h(
              View,
              { style: { minWidth: Math.max(260, cols.length * 100) } },
              h(
                View,
                { style: { flexDirection: "row", borderBottomWidth: 1, borderBottomColor: colors.border, paddingBottom: 6 } },
                cols.map(function (col, cIdx) {
                  return h(
                    Pressable,
                    {
                      key: key + "_th_" + cIdx,
                      disabled: !col.sortable,
                      onPress: function () {
                        sendAction({ kind: "table_sort", elementId: node.id || key, id: col.id });
                      },
                      style: { flex: 1, minWidth: 90, paddingRight: 8 },
                    },
                    h(Text, { style: { color: colors.foregroundMuted, fontWeight: "700", fontSize: 12 } }, col.label)
                  );
                })
              ),
              filteredRows.map(function (row, rIdx) {
                var cells = Array.isArray(row.cells) ? row.cells : [];
                return h(
                  View,
                  {
                    key: key + "_tr_" + rIdx,
                    style: {
                      flexDirection: "row",
                      paddingVertical: 6,
                      borderBottomWidth: rIdx === filteredRows.length - 1 ? 0 : 1,
                      borderBottomColor: colors.border,
                    },
                  },
                  cells.map(function (cell, cIdx) {
                    var display = cell.kind === "number"
                      ? String(cell.display || cell.value || "")
                      : cell.kind === "meter"
                        ? String(cell.label || Math.round((cell.ratio || 0) * 100) + "%")
                        : String(cell.text || "");
                    return h(
                      View,
                      { key: key + "_td_" + rIdx + "_" + cIdx, style: { flex: 1, minWidth: 90, paddingRight: 8 } },
                      h(
                        Text,
                        {
                          style: {
                            color: cell.tone ? toneColor(cell.tone, colors) : cell.muted ? colors.foregroundMuted : colors.foreground,
                            fontFamily: cell.mono ? "monospace" : undefined,
                            fontSize: 12,
                          },
                        },
                        display
                      )
                    );
                  })
                );
              })
            )
          )
        );
      }

      if (k === "callout") {
        var cCol = toneColor(node.tone, colors);
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderLeftWidth: 4,
              borderLeftColor: cCol,
              borderRadius: 8,
              padding: 12,
              gap: 6,
            },
          },
          node.title ? h(Text, { style: { color: cCol, fontWeight: "700", fontSize: 14 } }, node.title) : null,
          h(Text, { style: { color: colors.foreground, fontSize: 13 } }, String(node.body || "")),
          node.actionLabel && node.actionId
            ? renderButton(node.actionLabel, function () {
                sendAction({ kind: "press", id: node.actionId });
              }, { key: key + "_act" })
            : null
        );
      }

      if (k === "key_value_grid") {
        var entries = Array.isArray(node.entries) ? node.entries : [];
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 10,
              gap: 8,
            },
          },
          node.title ? h(Text, { style: { color: colors.foreground, fontWeight: "700", fontSize: 14 } }, node.title) : null,
          h(
            View,
            { style: { flexDirection: "row", flexWrap: "wrap", gap: 10 } },
            entries.map(function (entry, idx) {
              return h(
                View,
                { key: key + "_kv_" + idx, style: { minWidth: compact ? "45%" : 150, flex: 1 } },
                h(Text, { style: { color: colors.foregroundMuted, fontSize: 11 } }, entry.key),
                h(
                  Text,
                  {
                    selectable: true,
                    style: {
                      color: entry.tone && entry.tone !== "neutral" ? toneColor(entry.tone, colors) : colors.foreground,
                      fontFamily: entry.mono ? "monospace" : undefined,
                      fontWeight: "600",
                      fontSize: 13,
                    },
                  },
                  entry.value
                )
              );
            })
          )
        );
      }

      if (k === "stepper") {
        var steps = Array.isArray(node.steps) ? node.steps : [];
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 10,
              gap: 8,
            },
          },
          steps.map(function (st, idx) {
            var sCol = toneColor(st.status, colors);
            var marker = st.status === "done" ? "[OK]" : st.status === "failed" ? "[X]" : st.status === "active" ? "[*]" : "[ ]";
            return h(
              View,
              { key: key + "_st_" + idx, style: { flexDirection: "row", alignItems: "flex-start", gap: 8 } },
              h(Text, { style: { color: sCol, fontFamily: "monospace", fontWeight: "700", fontSize: 12 } }, marker),
              h(
                View,
                { style: { flex: 1 } },
                h(Text, { style: { color: colors.foreground, fontWeight: "600", fontSize: 13 } }, st.label),
                st.detail ? h(Text, { style: { color: colors.foregroundMuted, fontSize: 12 } }, st.detail) : null
              )
            );
          })
        );
      }

      if (k === "diff_strip") {
        var dKey = node.id || key;
        var isCollapsed = Object.prototype.hasOwnProperty.call(localCollapsed, dKey)
          ? localCollapsed[dKey]
          : Boolean(node.collapsed);
        var dLines = Array.isArray(node.lines) ? node.lines : [];
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 10,
              gap: 6,
            },
          },
          h(
            Pressable,
            {
              onPress: function () {
                setLocalCollapsed(function (prev) {
                  var copy = Object.assign({}, prev);
                  copy[dKey] = !isCollapsed;
                  return copy;
                });
              },
              style: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
            },
            h(Text, { style: { color: colors.foreground, fontFamily: "monospace", fontWeight: "600", fontSize: 12 } }, String(node.path || "diff")),
            h(
              View,
              { style: { flexDirection: "row", gap: 8 } },
              h(Text, { style: { color: colors.statusSuccess, fontSize: 12, fontWeight: "700" } }, "+" + String(node.addedLines || 0)),
              h(Text, { style: { color: colors.statusDanger, fontSize: 12, fontWeight: "700" } }, "-" + String(node.removedLines || 0))
            )
          ),
          !isCollapsed
            ? h(
                View,
                { style: { gap: 2 } },
                dLines.map(function (ln, idx) {
                  var prefix = ln.kind > 0 ? "+ " : ln.kind < 0 ? "- " : "  ";
                  var lCol = ln.kind > 0 ? colors.statusSuccess : ln.kind < 0 ? colors.statusDanger : colors.foregroundMuted;
                  return h(
                    Text,
                    { key: key + "_dl_" + idx, style: { color: lCol, fontFamily: "monospace", fontSize: 11 } },
                    prefix + String(ln.text || "")
                  );
                })
              )
            : null
        );
      }

      if (k === "split") {
        var sChildren = Array.isArray(node.children) ? node.children : [];
        return h(
          View,
          {
            key: key,
            style: {
              flexDirection: compact ? "column" : "row",
              gap: 12,
            },
          },
          sChildren.map(function (child, idx) {
            return h(
              View,
              { key: key + "_sp_" + idx, style: compact ? { width: "100%" } : { flex: 1 } },
              renderNode(child, key + "_sc_" + idx)
            );
          })
        );
      }

      if (k === "tabs") {
        var tabs = Array.isArray(node.tabs) ? node.tabs : [];
        var tabKey = node.id || key;
        var activeId = localTabs[tabKey] || node.activeTabId || (tabs[0] && tabs[0].id) || "";
        var activeTab = tabs[0] || null;
        for (var ti = 0; ti < tabs.length; ti++) {
          if (tabs[ti].id === activeId) {
            activeTab = tabs[ti];
            break;
          }
        }
        return h(
          View,
          { key: key, style: { gap: 10 } },
          h(
            View,
            { style: { flexDirection: "row", flexWrap: "wrap", gap: 6, borderBottomWidth: 1, borderBottomColor: colors.border, paddingBottom: 8 } },
            tabs.map(function (tab, idx) {
              var isAct = activeTab && tab.id === activeTab.id;
              return h(
                Pressable,
                {
                  key: key + "_tab_" + idx,
                  onPress: function () {
                    setLocalTabs(function (prev) {
                      var copy = Object.assign({}, prev);
                      copy[tabKey] = tab.id;
                      return copy;
                    });
                  },
                  style: {
                    backgroundColor: isAct ? colors.accent : colors.surface2,
                    borderRadius: 8,
                    paddingHorizontal: 12,
                    paddingVertical: 6,
                  },
                },
                h(
                  Text,
                  { style: { color: isAct ? colors.accentForeground : colors.foreground, fontWeight: "600", fontSize: 13 } },
                  tab.badge ? tab.label + " (" + tab.badge + ")" : tab.label
                )
              );
            })
          ),
          activeTab && activeTab.content ? renderNode(activeTab.content, key + "_tc_" + activeTab.id) : null
        );
      }

      if (k === "segmented_progress") {
        var segs = Array.isArray(node.segments) ? node.segments : [];
        var sum = 0;
        for (var si = 0; si < segs.length; si++) sum += Number(segs[si].count) || 0;
        var total = typeof node.total === "number" && node.total > sum ? node.total : sum || 1;
        var workers = Array.isArray(node.workerBars) ? node.workerBars : [];
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 12,
              gap: 8,
            },
          },
          node.title ? h(Text, { style: { color: colors.foreground, fontWeight: "700", fontSize: 14 } }, node.title) : null,
          h(
            View,
            { style: { flexDirection: "row", height: 14, borderRadius: 7, overflow: "hidden", backgroundColor: colors.surface2 } },
            segs.map(function (seg, idx) {
              var pct = total > 0 ? ((Number(seg.count) || 0) / total) * 100 : 0;
              if (pct <= 0) return null;
              return h(Pressable, {
                key: key + "_seg_" + idx,
                disabled: !seg.actionId,
                onPress: function () {
                  if (seg.actionId) sendAction({ kind: "press", id: seg.actionId });
                },
                style: {
                  width: pct + "%",
                  height: "100%",
                  backgroundColor: toneColor(seg.tone, colors),
                },
              });
            })
          ),
          node.showLegend !== false
            ? h(
                View,
                { style: { flexDirection: "row", flexWrap: "wrap", gap: 10 } },
                segs.map(function (seg, idx) {
                  return h(
                    Text,
                    { key: key + "_sl_" + idx, style: { color: toneColor(seg.tone, colors), fontSize: 12, fontWeight: "600" } },
                    seg.label + ": " + String(seg.count)
                  );
                })
              )
            : null,
          workers.length > 0
            ? h(
                View,
                { style: { gap: 6, marginTop: 4 } },
                workers.map(function (w, idx) {
                  var ratio = Math.min(1, Math.max(0, (Number(w.elapsedMs) || 0) / Math.max(1, Number(w.timeoutMs) || 1)));
                  return h(
                    View,
                    { key: key + "_wb_" + idx, style: { gap: 2 } },
                    h(
                      View,
                      { style: { flexDirection: "row", justifyContent: "space-between" } },
                      h(Text, { style: { color: colors.foreground, fontSize: 12 } }, w.label),
                      h(Text, { style: { color: colors.foregroundMuted, fontSize: 11 } }, Math.round(ratio * 100) + "%")
                    ),
                    h(
                      View,
                      { style: { height: 6, backgroundColor: colors.surface2, borderRadius: 3, overflow: "hidden" } },
                      h(View, { style: { width: Math.round(ratio * 100) + "%", height: "100%", backgroundColor: toneColor(w.tone, colors) } })
                    )
                  );
                })
              )
            : null
        );
      }

      if (k === "status_grid") {
        var chips = Array.isArray(node.filterChips) ? node.filterChips : [];
        var cells = Array.isArray(node.cells) ? node.cells : [];
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 12,
              gap: 8,
            },
          },
          node.title ? h(Text, { style: { color: colors.foreground, fontWeight: "700", fontSize: 14 } }, node.title) : null,
          chips.length > 0
            ? h(
                View,
                { style: { flexDirection: "row", flexWrap: "wrap", gap: 6 } },
                chips.map(function (chip, idx) {
                  return h(
                    Pressable,
                    {
                      key: key + "_fc_" + idx,
                      onPress: function () {
                        sendAction({ kind: "status_grid_filter", elementId: node.id || key, id: chip.id });
                      },
                      style: {
                        backgroundColor: chip.active ? colors.accent : colors.surface2,
                        borderRadius: 999,
                        paddingHorizontal: 10,
                        paddingVertical: 4,
                      },
                    },
                    h(
                      Text,
                      { style: { color: chip.active ? colors.accentForeground : colors.foreground, fontSize: 12, fontWeight: "600" } },
                      chip.label + " (" + String(chip.count) + ")"
                    )
                  );
                })
              )
            : null,
          h(
            View,
            { style: { flexDirection: "row", flexWrap: "wrap", gap: 6 } },
            cells.map(function (cell, idx) {
              var col = toneColor(cell.state || cell.tone, colors);
              var isSel = node.selectedCellId && node.selectedCellId === cell.id;
              return h(
                Pressable,
                {
                  key: key + "_sc_" + idx,
                  onPress: function () {
                    sendAction({
                      kind: cell.actionId ? "press" : "status_grid_select",
                      elementId: node.id || key,
                      id: cell.actionId || cell.id,
                    });
                  },
                  style: {
                    backgroundColor: colors.surface2,
                    borderColor: isSel ? colors.accent : col,
                    borderWidth: isSel ? 2 : 1,
                    borderRadius: 6,
                    paddingHorizontal: 8,
                    paddingVertical: 6,
                    minWidth: 44,
                    alignItems: "center",
                  },
                },
                h(Text, { style: { color: col, fontWeight: "700", fontSize: 11 } }, cell.shortLabel)
              );
            })
          )
        );
      }

      if (k === "stream_feed") {
        var sfKey = node.id || key;
        var sfQuery = Object.prototype.hasOwnProperty.call(localFilters, sfKey)
          ? localFilters[sfKey]
          : String(node.filterQuery || "");
        var sfLower = sfQuery.trim().toLowerCase();
        var sfLines = Array.isArray(node.lines) ? node.lines : [];
        var visibleLines = sfLower
          ? sfLines.filter(function (ln) {
              return String(ln.text || "").toLowerCase().indexOf(sfLower) !== -1;
            })
          : sfLines;
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 10,
              gap: 6,
            },
          },
          h(
            View,
            { style: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" } },
            h(Text, { style: { color: colors.foreground, fontWeight: "700", fontSize: 14 } }, node.title || "Stream"),
            h(
              Text,
              { style: { color: colors.foregroundMuted, fontSize: 11 } },
              (node.paused ? "Paused" : "Ready") + (node.droppedPrefixLines > 0 ? " | -" + String(node.droppedPrefixLines) + " evicted" : "")
            )
          ),
          h(TextInput, {
            value: sfQuery,
            placeholder: "Filter stream...",
            placeholderTextColor: colors.foregroundMuted,
            onChangeText: function (next) {
              setLocalFilters(function (prev) {
                var copy = Object.assign({}, prev);
                copy[sfKey] = next;
                return copy;
              });
            },
            style: {
              backgroundColor: colors.surface0,
              color: colors.foreground,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 6,
              paddingHorizontal: 8,
              paddingVertical: 5,
              fontSize: 12,
            },
          }),
          h(
            ScrollView,
            { style: { maxHeight: 220 } },
            visibleLines.map(function (ln, idx) {
              var lCol = ln.kind === "error" || ln.kind === "stderr" || ln.kind === "diff_del"
                ? colors.statusDanger
                : ln.kind === "warning"
                  ? colors.statusWarning
                  : ln.kind === "diff_add"
                    ? colors.statusSuccess
                    : colors.foreground;
              var prefix = (ln.gutterTag ? "[" + ln.gutterTag + "] " : "") + String(ln.text || "") + (ln.repeatCount > 1 ? " x" + String(ln.repeatCount) : "");
              return h(
                Text,
                { key: key + "_sf_" + idx, style: { color: lCol, fontFamily: "monospace", fontSize: 11, paddingVertical: 1 } },
                prefix
              );
            })
          )
        );
      }

      if (k === "checklist_tree") {
        var ctKey = node.id || key;
        var ctQuery = Object.prototype.hasOwnProperty.call(localFilters, ctKey)
          ? localFilters[ctKey]
          : String(node.searchQuery || "");
        var ctLower = ctQuery.trim().toLowerCase();
        var groups = Array.isArray(node.groups) ? node.groups : [];
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 12,
              gap: 8,
            },
          },
          node.title ? h(Text, { style: { color: colors.foreground, fontWeight: "700", fontSize: 14 } }, node.title) : null,
          node.searchable
            ? h(TextInput, {
                value: ctQuery,
                placeholder: "Search checklist...",
                placeholderTextColor: colors.foregroundMuted,
                onChangeText: function (next) {
                  setLocalFilters(function (prev) {
                    var copy = Object.assign({}, prev);
                    copy[ctKey] = next;
                    return copy;
                  });
                },
                style: {
                  backgroundColor: colors.surface0,
                  color: colors.foreground,
                  borderColor: colors.border,
                  borderWidth: 1,
                  borderRadius: 6,
                  paddingHorizontal: 8,
                  paddingVertical: 5,
                  fontSize: 12,
                },
              })
            : null,
          groups.map(function (grp, gIdx) {
            var gCollapseKey = ctKey + "_grp_" + grp.id;
            var gExpanded = Object.prototype.hasOwnProperty.call(localCollapsed, gCollapseKey)
              ? !localCollapsed[gCollapseKey]
              : grp.expanded !== false;
            var gItems = Array.isArray(grp.items) ? grp.items : [];
            var done = typeof grp.completedCount === "number"
              ? grp.completedCount
              : gItems.filter(function (it) { return it.checked || it.status === "done"; }).length;
            var tot = typeof grp.totalCount === "number" ? grp.totalCount : gItems.length;
            var matching = ctLower
              ? gItems.filter(function (it) { return String(it.label || "").toLowerCase().indexOf(ctLower) !== -1; })
              : gItems;
            return h(
              View,
              { key: key + "_cg_" + gIdx, style: { gap: 6, borderTopWidth: gIdx === 0 ? 0 : 1, borderTopColor: colors.border, paddingTop: gIdx === 0 ? 0 : 8 } },
              h(
                Pressable,
                {
                  onPress: function () {
                    setLocalCollapsed(function (prev) {
                      var copy = Object.assign({}, prev);
                      copy[gCollapseKey] = gExpanded;
                      return copy;
                    });
                  },
                  style: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
                },
                h(Text, { style: { color: colors.foreground, fontWeight: "700", fontSize: 13 } }, (gExpanded ? "v " : "> ") + grp.title),
                h(Text, { style: { color: colors.foregroundMuted, fontSize: 12 } }, String(done) + "/" + String(tot))
              ),
              node.showGroupProgress !== false && tot > 0
                ? h(
                    View,
                    { style: { height: 5, backgroundColor: colors.surface2, borderRadius: 3, overflow: "hidden" } },
                    h(View, { style: { width: Math.round((done / tot) * 100) + "%", height: "100%", backgroundColor: colors.statusSuccess } })
                  )
                : null,
              gExpanded
                ? matching.map(function (it, iIdx) {
                    var mark = it.checked || it.status === "done" ? "[x]" : it.status === "failed" ? "[!]" : "[ ]";
                    return h(
                      Pressable,
                      {
                        key: key + "_ci_" + gIdx + "_" + iIdx,
                        disabled: !it.interactive && !it.actionId,
                        onPress: function () {
                          sendAction({
                            kind: "checklist_toggle",
                            elementId: node.id || key,
                            id: it.actionId || it.id,
                            value: !it.checked,
                          });
                        },
                        style: { flexDirection: "row", gap: 8, paddingVertical: 3 },
                      },
                      h(Text, { style: { color: toneColor(it.status, colors), fontFamily: "monospace", fontSize: 12 } }, mark),
                      h(
                        View,
                        { style: { flex: 1 } },
                        h(Text, { style: { color: colors.foreground, fontSize: 13 } }, it.label),
                        it.detail ? h(Text, { style: { color: colors.foregroundMuted, fontSize: 11 } }, it.detail) : null
                      )
                    );
                  })
                : null
            );
          })
        );
      }

      if (k === "action_bar") {
        var actions = Array.isArray(node.actions) ? node.actions : [];
        return h(
          View,
          { key: key, style: { gap: 8 } },
          h(
            View,
            { style: { flexDirection: "row", flexWrap: "wrap", gap: 8 } },
            actions.map(function (act, idx) {
              var actKey = (node.id || key) + ":" + act.actionId;
              return renderButton(
                act.label,
                function () {
                  if (act.confirm) {
                    setArmedAction({ key: actKey, elementId: node.id || key, action: act });
                    sendAction({
                      kind: "action_bar",
                      elementId: node.id || key,
                      actionId: act.actionId,
                      id: act.actionId,
                      stage: "armed",
                    });
                  } else {
                    sendAction({
                      kind: "action_bar",
                      elementId: node.id || key,
                      actionId: act.actionId,
                      id: act.actionId,
                      stage: "direct",
                    });
                  }
                },
                { key: key + "_ab_" + idx, disabled: Boolean(act.disabled), tone: act.tone, primary: act.tone === "accent" }
              );
            })
          ),
          armedAction && armedAction.elementId === (node.id || key)
            ? h(
                View,
                {
                  style: {
                    backgroundColor: colors.surface2,
                    borderColor: colors.statusDanger,
                    borderWidth: 1,
                    borderRadius: 8,
                    padding: 10,
                    gap: 8,
                  },
                },
                h(Text, { style: { color: colors.foreground, fontWeight: "600", fontSize: 13 } }, armedAction.action.confirm.promptLabel),
                h(
                  View,
                  { style: { flexDirection: "row", gap: 8 } },
                  renderButton(
                    armedAction.action.confirm.confirmLabel || "Confirm",
                    function () {
                      var target = armedAction.action;
                      setArmedAction(null);
                      sendAction({
                        kind: "action_bar",
                        elementId: node.id || key,
                        actionId: target.actionId,
                        id: target.actionId,
                        stage: "confirmed",
                      });
                    },
                    { key: key + "_ab_confirm", tone: "danger" }
                  ),
                  renderButton(
                    armedAction.action.confirm.cancelLabel || "Cancel",
                    function () {
                      var target = armedAction.action;
                      setArmedAction(null);
                      sendAction({
                        kind: "action_bar",
                        elementId: node.id || key,
                        actionId: target.actionId,
                        id: target.actionId,
                        stage: "cancelled",
                      });
                    },
                    { key: key + "_ab_cancel" }
                  )
                )
              )
            : null
        );
      }

      if (k === "control_form") {
        var fields = Array.isArray(node.fields) ? node.fields : [];
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 12,
              gap: 12,
            },
          },
          node.title ? h(Text, { style: { color: colors.foreground, fontWeight: "700", fontSize: 15 } }, node.title) : null,
          fields.map(function (field, idx) {
            var ctrl = field.control || { kind: "text", value: "" };
            var fId = field.fieldId;
            var controlEl = null;

            if (ctrl.kind === "toggle") {
              controlEl = h(Switch, {
                value: Boolean(ctrl.value),
                disabled: Boolean(field.disabled || busy),
                onValueChange: function (nextVal) {
                  sendAction({
                    kind: "field_changed",
                    elementId: node.id || key,
                    fieldId: fId,
                    id: fId,
                    value: { kind: "bool", value: nextVal },
                  });
                },
              });
            } else if (ctrl.kind === "slider" || ctrl.kind === "number") {
              var cur = Number(ctrl.value) || 0;
              var minV = Number(ctrl.min) || 0;
              var maxV = Number(ctrl.max) || 100;
              var stepV = Number(ctrl.step) || 1;
              var pct = maxV > minV ? Math.round(((cur - minV) / (maxV - minV)) * 100) : 0;
              controlEl = h(
                View,
                { style: { gap: 6 } },
                h(
                  View,
                  { style: { flexDirection: "row", alignItems: "center", gap: 8 } },
                  renderButton("-", function () {
                    var next = Math.max(minV, cur - stepV);
                    sendAction({
                      kind: "field_changed",
                      elementId: node.id || key,
                      fieldId: fId,
                      id: fId,
                      value: { kind: ctrl.kind === "slider" ? "float" : "int", value: next },
                    });
                  }, { key: key + "_dec_" + idx, disabled: field.disabled || cur <= minV }),
                  h(
                    Text,
                    { style: { color: colors.foreground, fontWeight: "700", fontSize: 14, minWidth: 56, textAlign: "center" } },
                    fmtNum(cur) + (ctrl.unit ? " " + ctrl.unit : "")
                  ),
                  renderButton("+", function () {
                    var next = Math.min(maxV, cur + stepV);
                    sendAction({
                      kind: "field_changed",
                      elementId: node.id || key,
                      fieldId: fId,
                      id: fId,
                      value: { kind: ctrl.kind === "slider" ? "float" : "int", value: next },
                    });
                  }, { key: key + "_inc_" + idx, disabled: field.disabled || cur >= maxV })
                ),
                ctrl.kind === "slider"
                  ? h(
                      View,
                      { style: { height: 6, backgroundColor: colors.surface2, borderRadius: 3, overflow: "hidden" } },
                      h(View, { style: { width: Math.max(0, Math.min(100, pct)) + "%", height: "100%", backgroundColor: colors.accent } })
                    )
                  : null
              );
            } else if (ctrl.kind === "select") {
              var sOpts = Array.isArray(ctrl.options) ? ctrl.options : [];
              controlEl = h(
                View,
                { style: { flexDirection: "row", flexWrap: "wrap", gap: 6 } },
                sOpts.map(function (opt, oIdx) {
                  var active = opt.value === ctrl.value;
                  return h(
                    Pressable,
                    {
                      key: key + "_fopt_" + idx + "_" + oIdx,
                      disabled: Boolean(field.disabled || busy),
                      onPress: function () {
                        sendAction({
                          kind: "field_changed",
                          elementId: node.id || key,
                          fieldId: fId,
                          id: fId,
                          value: { kind: "select", value: opt.value },
                        });
                      },
                      style: {
                        backgroundColor: active ? colors.accent : colors.surface2,
                        borderColor: colors.border,
                        borderWidth: 1,
                        borderRadius: 8,
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                      },
                    },
                    h(Text, { style: { color: active ? colors.accentForeground : colors.foreground, fontSize: 12, fontWeight: "600" } }, opt.label)
                  );
                })
              );
            } else if (ctrl.kind === "password") {
              var pwKey = (node.id || key) + ":" + fId;
              var pwVal = localPasswords[pwKey] || "";
              controlEl = h(
                View,
                { style: { gap: 6 } },
                h(TextInput, {
                  value: pwVal,
                  secureTextEntry: true,
                  placeholder: ctrl.configured ? "Configured (enter new value to rotate)" : String(ctrl.placeholder || "Enter secret..."),
                  placeholderTextColor: colors.foregroundMuted,
                  editable: !field.disabled && !busy,
                  onChangeText: function (next) {
                    setLocalPasswords(function (prev) {
                      var copy = Object.assign({}, prev);
                      copy[pwKey] = next;
                      return copy;
                    });
                  },
                  style: {
                    backgroundColor: colors.surface0,
                    color: colors.foreground,
                    borderColor: colors.border,
                    borderWidth: 1,
                    borderRadius: 8,
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    fontSize: 13,
                  },
                }),
                renderButton("Stage Secret", function () {
                  var hasValue = pwVal.length > 0;
                  setLocalPasswords(function (prev) {
                    var copy = Object.assign({}, prev);
                    copy[pwKey] = "";
                    return copy;
                  });
                  sendAction({
                    kind: "field_changed",
                    elementId: node.id || key,
                    fieldId: fId,
                    id: fId,
                    value: { kind: "password", configured: hasValue },
                  });
                }, { key: key + "_pw_" + idx, disabled: field.disabled || pwVal.length === 0 })
              );
            } else {
              var tfKey = (node.id || key) + ":" + fId;
              var tfVal = Object.prototype.hasOwnProperty.call(drafts, tfKey) ? drafts[tfKey] : String(ctrl.value || "");
              controlEl = h(
                View,
                { style: { flexDirection: "row", gap: 6, alignItems: "center" } },
                h(TextInput, {
                  value: tfVal,
                  placeholder: String(ctrl.placeholder || ""),
                  placeholderTextColor: colors.foregroundMuted,
                  editable: !field.disabled && !busy,
                  onChangeText: function (next) {
                    setDrafts(function (prev) {
                      var copy = Object.assign({}, prev);
                      copy[tfKey] = next;
                      return copy;
                    });
                  },
                  style: {
                    flex: 1,
                    backgroundColor: colors.surface0,
                    color: colors.foreground,
                    borderColor: colors.border,
                    borderWidth: 1,
                    borderRadius: 8,
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    fontFamily: ctrl.mono ? "monospace" : undefined,
                    fontSize: 13,
                  },
                }),
                renderButton("Apply", function () {
                  sendAction({
                    kind: "field_changed",
                    elementId: node.id || key,
                    fieldId: fId,
                    id: fId,
                    value: { kind: "text", value: tfVal },
                  });
                }, { key: key + "_tf_" + idx, disabled: Boolean(field.disabled) })
              );
            }

            return h(
              View,
              { key: key + "_cf_" + idx, style: { gap: 4 } },
              h(Text, { style: { color: colors.foreground, fontWeight: "600", fontSize: 13 } }, field.label),
              field.description ? h(Text, { style: { color: colors.foregroundMuted, fontSize: 11 } }, field.description) : null,
              controlEl,
              field.validationError ? h(Text, { style: { color: colors.statusDanger, fontSize: 11 } }, field.validationError) : null
            );
          })
        );
      }

      if (k === "command_preview") {
        var cpArgs = Array.isArray(node.args) ? node.args : [];
        var renderedCmd = [String(node.program || "")].concat(
          cpArgs.map(function (a) { return a.redacted ? "<REDACTED>" : String(a.text || ""); })
        ).join(" ").trim();
        var blocked = Boolean(node.blockedReason);
        var launches = Array.isArray(node.launchActions) ? node.launchActions : [];
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: blocked ? colors.statusDanger : colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 12,
              gap: 8,
            },
          },
          node.title ? h(Text, { style: { color: colors.foreground, fontWeight: "700", fontSize: 14 } }, node.title) : null,
          node.cwdLabel ? h(Text, { style: { color: colors.foregroundMuted, fontSize: 11, fontFamily: "monospace" } }, "cwd: " + node.cwdLabel) : null,
          h(
            View,
            { style: { backgroundColor: colors.surface0, borderRadius: 6, padding: 10 } },
            h(Text, { selectable: true, style: { color: colors.foreground, fontFamily: "monospace", fontSize: 12 } }, renderedCmd)
          ),
          blocked
            ? h(
                View,
                { style: { backgroundColor: colors.surface2, borderLeftWidth: 3, borderLeftColor: colors.statusDanger, padding: 8, borderRadius: 6 } },
                h(Text, { style: { color: colors.statusDanger, fontWeight: "600", fontSize: 12 } }, "Blocked: " + node.blockedReason)
              )
            : null,
          h(
            View,
            { style: { flexDirection: "row", flexWrap: "wrap", gap: 8 } },
            node.allowCopy !== false
              ? renderButton("Copy Command", function () {
                  var ok = tryCopyText(renderedCmd);
                  setToastMsg(ok ? "Copied command" : "Command ready");
                }, { key: key + "_cp_cmd" })
              : null,
            launches.map(function (la, idx) {
              return renderButton(
                la.label,
                function () {
                  sendAction({
                    kind: "command_preview_launch",
                    elementId: node.id || key,
                    actionId: la.actionId,
                    id: la.actionId,
                  });
                },
                { key: key + "_la_" + idx, disabled: blocked, tone: la.tone, primary: !blocked }
              );
            })
          )
        );
      }

      if (k === "secret_field") {
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 12,
              gap: 8,
            },
          },
          h(
            View,
            { style: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" } },
            h(Text, { style: { color: colors.foreground, fontWeight: "700", fontSize: 13 } }, String(node.label || "Secret")),
            node.vaultHandleRef
              ? h(Text, { style: { color: colors.foregroundMuted, fontFamily: "monospace", fontSize: 11 } }, node.vaultHandleRef)
              : null
          ),
          h(
            Text,
            { style: { color: colors.foreground, fontFamily: "monospace", fontSize: 15, letterSpacing: 1 } },
            String(node.maskedPreview || "••••••••••••")
          ),
          h(
            View,
            { style: { flexDirection: "row", flexWrap: "wrap", gap: 8 } },
            node.allowCopy !== false
              ? renderButton("Copy Secret", function () {
                  sendAction({
                    kind: "secret_field_copy",
                    elementId: node.id || key,
                    actionId: node.copyActionId || node.id || key,
                    id: node.copyActionId || node.id || key,
                  });
                }, { key: key + "_sf_copy" })
              : null,
            node.allowReveal
              ? renderButton("Reveal", function () {
                  sendAction({
                    kind: "secret_field_reveal",
                    elementId: node.id || key,
                    actionId: node.revealActionId || node.id || key,
                    id: node.revealActionId || node.id || key,
                  });
                }, { key: key + "_sf_rev" })
              : null
          )
        );
      }

      if (k === "countdown_code") {
        var nowMs = Date.now();
        var periodMs = Math.max(1000, Number(node.periodMs) || 30000);
        var expiresAtMs = Number(node.expiresAtMs) || 0;
        var remainingMs = expiresAtMs > nowMs ? Math.min(periodMs, expiresAtMs - nowMs) : 0;
        var remainingSec = Math.ceil(remainingMs / 1000);
        var ratio = Math.max(0, Math.min(1, remainingMs / periodMs));
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 12,
              gap: 8,
            },
          },
          h(
            View,
            { style: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" } },
            h(Text, { style: { color: colors.foreground, fontWeight: "700", fontSize: 13 } }, String(node.label || "Code")),
            h(Text, { style: { color: colors.foregroundMuted, fontSize: 12 } }, String(remainingSec) + "s remaining")
          ),
          h(
            Text,
            { style: { color: colors.foreground, fontFamily: "monospace", fontSize: 20, fontWeight: "700", letterSpacing: 2 } },
            String(node.maskedPlaceholder || "••• •••")
          ),
          h(
            View,
            { style: { height: 6, backgroundColor: colors.surface2, borderRadius: 3, overflow: "hidden" } },
            h(View, { style: { width: Math.round(ratio * 100) + "%", height: "100%", backgroundColor: toneColor(node.tone || "accent", colors) } })
          ),
          node.allowCopy !== false
            ? renderButton("Copy Code", function () {
                sendAction({
                  kind: "countdown_code_copy",
                  elementId: node.id || key,
                  id: node.id || key,
                });
              }, { key: key + "_cc_copy" })
            : null
        );
      }

      if (k === "badge_row") {
        var badges = Array.isArray(node.badges) ? node.badges : [];
        return h(
          View,
          { key: key, style: { gap: 6 } },
          node.title ? h(Text, { style: { color: colors.foregroundMuted, fontSize: 12, fontWeight: "600" } }, node.title) : null,
          h(
            View,
            { style: { flexDirection: "row", flexWrap: "wrap", gap: 6 } },
            badges.map(function (b, idx) {
              var bCol = toneColor(b.tone, colors);
              var label = b.value ? b.label + ": " + b.value : b.label;
              var pill = h(
                View,
                {
                  style: {
                    backgroundColor: colors.surface2,
                    borderColor: bCol,
                    borderWidth: 1,
                    borderRadius: 999,
                    paddingHorizontal: 10,
                    paddingVertical: 4,
                  },
                },
                h(Text, { style: { color: bCol, fontSize: 12, fontWeight: "600" } }, label)
              );
              return b.actionId
                ? h(
                    Pressable,
                    {
                      key: key + "_br_" + idx,
                      onPress: function () {
                        sendAction({ kind: "badge_row_click", elementId: node.id || key, actionId: b.actionId, id: b.actionId });
                      },
                    },
                    pill
                  )
                : h(View, { key: key + "_br_" + idx }, pill);
            })
          )
        );
      }

      if (k === "line_plot" || k === "scatter_plot") {
        var pSeries = Array.isArray(node.series) ? node.series : [];
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 12,
              gap: 8,
            },
          },
          node.title ? h(Text, { style: { color: colors.foreground, fontWeight: "700", fontSize: 14 } }, node.title) : null,
          node.subtitle ? h(Text, { style: { color: colors.foregroundMuted, fontSize: 12 } }, node.subtitle) : null,
          node.xLabel || node.yLabel
            ? h(Text, { style: { color: colors.foregroundMuted, fontSize: 11 } }, (node.yLabel || "Y") + " vs " + (node.xLabel || "X"))
            : null,
          pSeries.map(function (s, idx) {
            var pts = Array.isArray(s.points) ? s.points : [];
            var ys = pts.map(function (p) { return p.y; });
            var minY = ys.length ? Math.min.apply(null, ys) : 0;
            var maxY = ys.length ? Math.max.apply(null, ys) : 0;
            var last = pts.length ? pts[pts.length - 1] : null;
            var sCol = SERIES_PALETTE[idx % SERIES_PALETTE.length];
            return h(
              View,
              { key: key + "_ps_" + idx, style: { gap: 4, borderTopWidth: idx === 0 ? 0 : 1, borderTopColor: colors.border, paddingTop: idx === 0 ? 0 : 6 } },
              h(
                View,
                { style: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" } },
                h(Text, { style: { color: sCol, fontWeight: "700", fontSize: 12 } }, s.label + " (" + String(pts.length) + " pts)"),
                h(
                  Text,
                  { style: { color: colors.foregroundMuted, fontSize: 11, fontFamily: "monospace" } },
                  last ? "min " + fmtNum(minY) + " | last " + fmtNum(last.y) + " | max " + fmtNum(maxY) : "empty"
                )
              ),
              renderSparklineBars(ys, key + "_p_" + idx)
            );
          })
        );
      }

      if (k === "bar_chart") {
        var cats = Array.isArray(node.categories) ? node.categories : [];
        var bSeries = Array.isArray(node.series) ? node.series : [];
        var maxVal = 0;
        for (var ci = 0; ci < cats.length; ci++) {
          var rowSum = 0;
          for (var bs = 0; bs < bSeries.length; bs++) {
            var v = Math.abs(Number((bSeries[bs].values || [])[ci]) || 0);
            if (node.mode === "stacked") rowSum += v;
            else if (v > maxVal) maxVal = v;
          }
          if (node.mode === "stacked" && rowSum > maxVal) maxVal = rowSum;
        }
        if (maxVal <= 0) maxVal = 1;
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 12,
              gap: 8,
            },
          },
          node.title ? h(Text, { style: { color: colors.foreground, fontWeight: "700", fontSize: 14 } }, node.title) : null,
          h(
            View,
            { style: { flexDirection: "row", flexWrap: "wrap", gap: 10 } },
            bSeries.map(function (s, idx) {
              return h(Text, { key: key + "_bl_" + idx, style: { color: SERIES_PALETTE[idx % SERIES_PALETTE.length], fontSize: 11, fontWeight: "600" } }, s.label);
            })
          ),
          cats.map(function (cat, cIdx) {
            return h(
              View,
              { key: key + "_bc_" + cIdx, style: { gap: 4 } },
              h(Text, { style: { color: colors.foreground, fontSize: 12, fontWeight: "600" } }, cat),
              bSeries.map(function (s, sIdx) {
                var val = Number((s.values || [])[cIdx]) || 0;
                var pct = Math.max(2, Math.round((Math.abs(val) / maxVal) * 100));
                return h(
                  View,
                  { key: key + "_bv_" + cIdx + "_" + sIdx, style: { flexDirection: "row", alignItems: "center", gap: 8 } },
                  h(
                    View,
                    { style: { flex: 1, height: 10, backgroundColor: colors.surface2, borderRadius: 4, overflow: "hidden" } },
                    h(View, { style: { width: pct + "%", height: "100%", backgroundColor: SERIES_PALETTE[sIdx % SERIES_PALETTE.length] } })
                  ),
                  h(Text, { style: { color: colors.foregroundMuted, fontSize: 11, fontFamily: "monospace", minWidth: 44, textAlign: "right" } }, fmtNum(val))
                );
              })
            );
          })
        );
      }

      if (k === "histogram") {
        var samples = Array.isArray(node.samples) ? node.samples.slice().sort(function (a, b) { return a - b; }) : [];
        var binCount = Math.max(1, Math.min(16, Number(node.binCount) || 8));
        var bins = [];
        for (var bi = 0; bi < binCount; bi++) bins.push(0);
        var hMin = samples.length ? samples[0] : 0;
        var hMax = samples.length ? samples[samples.length - 1] : 1;
        var hSpan = hMax - hMin || 1;
        for (var si2 = 0; si2 < samples.length; si2++) {
          var bIdx = Math.min(binCount - 1, Math.floor(((samples[si2] - hMin) / hSpan) * binCount));
          bins[bIdx] += 1;
        }
        var qList = Array.isArray(node.quantileMarkers) && node.quantileMarkers.length ? node.quantileMarkers : [50, 95, 99];
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 12,
              gap: 8,
            },
          },
          node.title ? h(Text, { style: { color: colors.foreground, fontWeight: "700", fontSize: 14 } }, node.title) : null,
          renderSparklineBars(bins, key + "_hist"),
          h(
            Text,
            { style: { color: colors.foregroundMuted, fontSize: 11, fontFamily: "monospace" } },
            "n=" + String(samples.length) + " | " + qList.map(function (q) { return "p" + String(q) + "=" + fmtNum(computePercentile(samples, q)); }).join(" | ")
          )
        );
      }

      if (k === "heatmap") {
        var rLabels = Array.isArray(node.rowLabels) ? node.rowLabels : [];
        var cLabels = Array.isArray(node.colLabels) ? node.colLabels : [];
        var vals = Array.isArray(node.values) ? node.values : [];
        var nums = vals.filter(function (v) { return typeof v === "number" && isFinite(v); });
        var hmMin = nums.length ? Math.min.apply(null, nums) : 0;
        var hmMax = nums.length ? Math.max.apply(null, nums) : 1;
        var hmSpan = hmMax - hmMin || 1;
        return h(
          View,
          {
            key: key,
            style: {
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 12,
              gap: 8,
            },
          },
          node.title ? h(Text, { style: { color: colors.foreground, fontWeight: "700", fontSize: 14 } }, node.title) : null,
          h(
            ScrollView,
            { horizontal: true },
            h(
              View,
              { style: { gap: 4 } },
              h(
                View,
                { style: { flexDirection: "row", gap: 4, paddingLeft: 64 } },
                cLabels.map(function (cl, idx) {
                  return h(Text, { key: key + "_hc_" + idx, style: { width: 44, color: colors.foregroundMuted, fontSize: 10, textAlign: "center" } }, cl);
                })
              ),
              rLabels.map(function (rl, rIdx) {
                return h(
                  View,
                  { key: key + "_hr_" + rIdx, style: { flexDirection: "row", alignItems: "center", gap: 4 } },
                  h(Text, { style: { width: 60, color: colors.foregroundMuted, fontSize: 11 } }, rl),
                  cLabels.map(function (_cl, cIdx) {
                    var cellVal = vals[rIdx * cLabels.length + cIdx];
                    var alpha = typeof cellVal === "number" ? 0.2 + 0.8 * ((cellVal - hmMin) / hmSpan) : 0.08;
                    return h(
                      View,
                      {
                        key: key + "_hm_" + rIdx + "_" + cIdx,
                        style: {
                          width: 44,
                          height: 24,
                          borderRadius: 4,
                          backgroundColor: colors.accent,
                          opacity: alpha,
                          alignItems: "center",
                          justifyContent: "center",
                        },
                      },
                      node.showCellValues && typeof cellVal === "number"
                        ? h(Text, { style: { color: colors.accentForeground, fontSize: 10, fontWeight: "700" } }, fmtNum(cellVal))
                        : null
                    );
                  })
                );
              })
            )
          )
        );
      }

      if (k === "sparkline") {
        return h(
          View,
          { key: key, style: { gap: 4 } },
          node.latestLabel ? h(Text, { style: { color: colors.foregroundMuted, fontSize: 11 } }, node.latestLabel) : null,
          renderSparklineBars(node.values, key)
        );
      }

      return h(
        View,
        {
          key: key,
          style: {
            backgroundColor: colors.surface1,
            borderColor: colors.border,
            borderWidth: 1,
            borderRadius: 8,
            padding: 10,
          },
        },
        h(
          Text,
          { style: { color: colors.foregroundMuted, fontSize: 12 } },
          "Unsupported element: " + String(node.rawKind || node.kind || "unknown")
        )
      );
    }

    return h(
      ScrollView,
      {
        style: { flex: 1, backgroundColor: colors.surface0 },
        contentContainerStyle: { padding: compact ? 12 : 16, gap: 12 },
      },
      subContract ? h(BridgeSubscriptionBridge, { onRefresh: loadScreen }) : null,
      h(
        View,
        { style: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 } },
        h(
          Text,
          { style: { color: colors.foreground, fontSize: 18, fontWeight: "700", flex: 1 } },
          (snapshot && snapshot.screen && snapshot.screen.title) || screenMeta.title
        ),
        renderButton(loading ? "Loading..." : "Refresh", loadScreen, { key: "bridge_refresh", disabled: loading })
      ),
      toastMsg
        ? h(
            View,
            { style: { backgroundColor: colors.surface2, borderColor: colors.accent, borderWidth: 1, borderRadius: 8, padding: 8 } },
            h(Text, { style: { color: colors.foreground, fontSize: 12 } }, toastMsg)
          )
        : null,
      errorMsg
        ? h(
            View,
            { style: { backgroundColor: colors.surface1, borderColor: colors.statusDanger, borderWidth: 1, borderRadius: 8, padding: 10 } },
            h(Text, { style: { color: colors.statusDanger, fontSize: 13 } }, errorMsg)
          )
        : null,
      loading && !snapshot
        ? h(Text, { style: { color: colors.foregroundMuted, fontSize: 13 } }, "Loading plugin UI...")
        : snapshot && snapshot.screen && snapshot.screen.tree
          ? renderNode(snapshot.screen.tree, "root")
          : null
    );
  };
}

exports.default = function contribute(plugin) {
  var disposers = [];
  var screens = Array.isArray(BRIDGE_CONFIG.screens) ? BRIDGE_CONFIG.screens : [];
  for (var i = 0; i < screens.length; i++) {
    (function (screenMeta, idx) {
      var ScreenComponent = createBridgeScreenComponent(BRIDGE_CONFIG, screenMeta);
      disposers.push(
        plugin.addScreen({
          id: screenMeta.id,
          title: screenMeta.title,
          Component: ScreenComponent,
        })
      );
      if (idx === 0 || screenMeta.isSettings) {
        disposers.push(
          plugin.addSettingsScreen({
            id: screenMeta.id,
            title: screenMeta.title,
            icon: screenMeta.icon || "SlidersHorizontal",
            Component: ScreenComponent,
          })
        );
      }
      disposers.push(
        plugin.addCommandCenterItem({
          id: "open-" + screenMeta.id,
          title: screenMeta.title,
          icon: screenMeta.icon || "LayoutGrid",
          context: "global",
          onSelect: function (ctx) {
            ctx.openScreen({ screenId: screenMeta.id });
          },
        })
      );
    })(screens[i], i);
  }
  var commands = Array.isArray(BRIDGE_CONFIG.commands) ? BRIDGE_CONFIG.commands : [];
  for (var c = 0; c < commands.length; c++) {
    (function (cmd) {
      var targetScreen = cmd.screenId || (screens[0] && screens[0].id) || BRIDGE_CONFIG.pluginId;
      disposers.push(
        plugin.addSlashCommand({
          name: cmd.name,
          description: cmd.title,
          argumentHint: cmd.argumentHint || "",
          context: cmd.context === "agent" ? "agent" : "workspace",
          onSubmit: function (ctx) {
            ctx.openScreen({ screenId: targetScreen });
          },
        })
      );
    })(commands[c]);
  }
  return function cleanup() {
    for (var d = disposers.length - 1; d >= 0; d--) {
      if (typeof disposers[d] === "function") disposers[d]();
    }
  };
};
`;

/**
 * Synthesizes a stock Paseo React Native client bundle wrapping the reusable generic
 * RN renderer. Produces Hermes-safe ES2020 CommonJS with zero async/await syntax
 * and zero non-standard native module dependencies.
 */
export function synthesizeRnClientBridgeBundle(metadata: BridgeMetadata): string {
  const serializedConfig = JSON.stringify(metadata);
  return `(function(require) {\nconst module = { exports: {} };\nconst exports = module.exports;\nvar BRIDGE_CONFIG = ${serializedConfig};\n${BRIDGE_RENDERER_BODY}\nreturn module.exports;\n})`;
}
