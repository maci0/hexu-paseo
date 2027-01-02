import type { AgentProgress } from "@getpaseo/protocol/agent-progress";
import { memo, useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ComposerTrackPill, ComposerTrackRow } from "@/composer/tracks";

export const AgentProgressPill = memo(function AgentProgressPill({
  targetKey,
  progress,
}: {
  targetKey?: string;
  progress: AgentProgress | null;
}) {
  if (!progress) return null;
  return <ProgressCard targetKey={targetKey} progress={progress} />;
});

const ProgressCard = memo(function ProgressCard({
  targetKey,
  progress,
}: {
  targetKey?: string;
  progress: AgentProgress;
}) {
  const pct = `${progress.percent}%`;
  const segments = useMemo(
    () => [
      {
        bucket: progress.percent < 100 ? ("running" as const) : null,
        text: pct,
      },
    ],
    [pct, progress.percent],
  );
  const accessibilityLabel = progress.status ? `${progress.status}, ${pct}` : `Progress ${pct}`;

  return (
    <ComposerTrackPill
      targetKey={targetKey}
      testID="agent-progress-pill"
      segments={segments}
      panelTitle="Progress"
      accessibilityLabel={accessibilityLabel}
    >
      <ComposerTrackRow>
        <View style={styles.content}>
          <View style={styles.header}>
            <Text style={styles.title}>Progress</Text>
            <Text style={styles.percent}>{pct}</Text>
          </View>
          <View style={styles.track}>
            <View
              style={[
                styles.fill,
                progress.percent >= 100 && styles.fillComplete,
                { width: `${progress.percent}%` },
              ]}
            />
          </View>
          {progress.status ? <Text style={styles.status}>{progress.status}</Text> : null}
        </View>
      </ComposerTrackRow>
    </ComposerTrackPill>
  );
});

const styles = StyleSheet.create((theme) => ({
  content: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "auto",
    minWidth: 0,
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[1],
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
  },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: "500",
  },
  percent: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontVariant: ["tabular-nums"],
  },
  track: {
    height: 4,
    borderRadius: 2,
    backgroundColor: theme.colors.surface2,
    overflow: "hidden",
  },
  fill: {
    height: "100%",
    borderRadius: 2,
    backgroundColor: theme.colors.statusDotRunning,
  },
  fillComplete: {
    backgroundColor: theme.colors.statusDotSuccess,
  },
  status: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
