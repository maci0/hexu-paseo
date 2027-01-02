// @vitest-environment jsdom

import { fireEvent, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("expo-router", () => ({ router: { push: vi.fn() } }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));
vi.mock("react-native", () => ({
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
}));
vi.mock("react-native-unistyles", () => ({
  StyleSheet: {
    create: (fn: unknown) =>
      typeof fn === "function"
        ? (fn as (theme: Record<string, unknown>) => Record<string, unknown>)({
            spacing: { 3: 12, 6: 24 },
            colors: new Proxy({}, { get: () => "#000" }),
            fontSize: new Proxy({}, { get: () => 14 }),
          })
        : fn,
  },
}));
vi.mock("@/components/settings", () => ({
  SettingsCard: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
  SettingsSection: ({
    children,
    testID,
  }: {
    children?: ReactNode;
    title?: string;
    trailing?: ReactNode;
    testID?: string;
  }) => <section data-testid={testID}>{children}</section>,
}));
vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    onPress,
    testID,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    testID?: string;
  }) => (
    <button type="button" data-testid={testID} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("@/components/ui/status-badge", () => ({ StatusBadge: () => null }));
vi.mock("@/constants/layout", () => ({ useIsCompactFormFactor: () => false }));
vi.mock("@/plugins/plugin-list", () => ({
  pluginDisplayName: ({ name }: { name: string }) => name,
}));
vi.mock("./host-copy", () => ({
  useChangeLabel: () => () => "",
  usePluginActivity: () => ({ run: {} }),
  useWhere: () => () => "",
}));
vi.mock("./host-menu", () => ({ PluginHostMenu: () => null }));
vi.mock("./host-states", () => ({ OfflineHosts: () => null }));
vi.mock("./menus", () => ({ PluginActionsMenu: () => null }));
vi.mock("./plugin-row", () => ({
  PluginRow: ({ name, testID }: { name: string; testID?: string }) => (
    <div data-testid={testID}>{name}</div>
  ),
}));

import { INSTALLED_PAGE, InstalledTab } from "./installed-tab";
import { hostPlugins } from "./plugin-hosts";
import { copyOf, localPlugin, pluginHost } from "./plugin-hosts.fixtures";
import type { MergedPluginDirectory } from "./queries";
import type { PluginGallery } from "./use-plugin-gallery";

function makeGallery(count: number): PluginGallery {
  const copies = Array.from({ length: count }, (_, index) =>
    copyOf({
      ...localPlugin(`plugin-${index}`),
      description: index % 2 === 0 ? "Even workflow" : "Odd helper",
    }),
  );
  const commands = {
    change: vi.fn(),
    install: vi.fn(),
    remove: vi.fn(),
    update: vi.fn(),
  } as unknown as PluginGallery["commands"];
  return { ...hostPlugins([pluginHost("srv-1", copies)]), commands };
}

const directory = {
  readerOf: () => undefined,
  prefetch: vi.fn(),
} as unknown as MergedPluginDirectory;

describe("InstalledTab pagination and filtering", () => {
  it("mounts only INSTALLED_PAGE items initially, loads more on demand, and resets page on query change", () => {
    const count = INSTALLED_PAGE * 2 + 10;
    const gallery = makeGallery(count);
    const onBrowse = vi.fn();
    const onInstall = vi.fn();

    const { queryAllByTestId, queryByTestId, rerender } = render(
      <InstalledTab
        gallery={gallery}
        directory={directory}
        query=""
        onBrowse={onBrowse}
        onInstall={onInstall}
      />,
    );

    expect(queryAllByTestId(/^plugin-row-/)).toHaveLength(INSTALLED_PAGE);
    const showMore = queryByTestId("plugin-installed-more");
    expect(showMore).not.toBeNull();

    // Load second page
    fireEvent.click(showMore!);
    expect(queryAllByTestId(/^plugin-row-/)).toHaveLength(INSTALLED_PAGE * 2);
    expect(queryByTestId("plugin-installed-more")).not.toBeNull();

    // Load remaining items
    fireEvent.click(queryByTestId("plugin-installed-more")!);
    expect(queryAllByTestId(/^plugin-row-/)).toHaveLength(count);
    expect(queryByTestId("plugin-installed-more")).toBeNull();

    // Changing query filters results and resets pagination back to INSTALLED_PAGE
    rerender(
      <InstalledTab
        gallery={gallery}
        directory={directory}
        query="even"
        onBrowse={onBrowse}
        onInstall={onInstall}
      />,
    );
    expect(queryAllByTestId(/^plugin-row-/)).toHaveLength(INSTALLED_PAGE);
    expect(queryByTestId("plugin-installed-more")).not.toBeNull();

    // Unmatched query renders empty state without show-more button
    rerender(
      <InstalledTab
        gallery={gallery}
        directory={directory}
        query="no-such-plugin"
        onBrowse={onBrowse}
        onInstall={onInstall}
      />,
    );
    expect(queryAllByTestId(/^plugin-row-/)).toHaveLength(0);
    expect(queryByTestId("plugin-installed-more")).toBeNull();
  });
});
