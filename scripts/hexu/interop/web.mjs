import assert from "node:assert/strict";
import { waitFor } from "./fixtures.mjs";

export async function browserJourney({ chromium, daemon, client, workspaceId, agentId, cwd }) {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
    page.on("console", (entry) => {
      if (entry.type() === "error") errors.push(entry.text());
    });

    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      return url.origin === daemon.http ? route.continue() : route.abort("blockedbyclient");
    });
    const sockets = [];
    const attemptedSockets = [];
    const warnings = [];
    page.on("console", (entry) => {
      if (entry.type() === "warning") warnings.push(entry.text());
    });
    const daemonSocketUrl = new URL(daemon.ws);
    await page.routeWebSocket(/.*/, (socket) => {
      const url = new URL(socket.url());
      attemptedSockets.push(url.origin + url.pathname);
      // The stock app normalizes 127.0.0.1 to localhost.
      if (
        url.protocol !== daemonSocketUrl.protocol ||
        url.port !== daemonSocketUrl.port ||
        url.pathname !== daemonSocketUrl.pathname ||
        !["127.0.0.1", "localhost"].includes(url.hostname)
      ) {
        socket.close({ code: 1008, reason: "Outside isolated fixture" });
        return;
      }
      sockets.push(socket.connectToServer());
    });
    await page.addInitScript(
      ({ endpoint, serverId }) => {
        const now = new Date().toISOString();
        const id = `direct:${endpoint}`;
        localStorage.setItem("@paseo:e2e", "1");
        localStorage.setItem(
          "@paseo:daemon-registry",
          JSON.stringify([
            {
              serverId,
              label: "Interop daemon",
              connections: [{ type: "directTcp", endpoint, id }],
              preferredConnectionId: id,
              createdAt: now,
              updatedAt: now,
            },
          ]),
        );
        localStorage.setItem("@paseo:onboarding", JSON.stringify({ completedAt: now }));
        localStorage.setItem("@paseo:app-settings", JSON.stringify({ chatDisplay: "full" }));
      },
      { endpoint: daemon.endpoint, serverId: daemon.serverId },
    );

    try {
      const url = `${daemon.http}/h/${daemon.serverId}/workspace/${workspaceId}`;
      const response = await page.goto(url, { waitUntil: "domcontentloaded" });
      assert.equal(response.status(), 200);
      const workspaceRow = page.getByTestId(
        `sidebar-workspace-row-${daemon.serverId}:${workspaceId}`,
      );
      await workspaceRow.getByText("Browser interop", { exact: true }).waitFor();
      await workspaceRow.click();

      const agentTab = page.getByTestId(`workspace-tab-agent_${agentId}`).filter({ visible: true });
      await agentTab.click();
      const composer = page
        .getByRole("textbox", { name: "Message agent..." })
        .filter({ visible: true });
      const send = async (prompt) => {
        await composer.fill(prompt);
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        await page.getByText(prompt, { exact: true }).filter({ visible: true }).first().waitFor();
        await waitFor("the browser prompt in the server transcript", async () =>
          JSON.stringify((await client.fetchAgentTimeline(agentId)).entries).includes(prompt),
        );
      };
      await send("Emit a synthetic permission with long options.");
      await page
        .getByText("How should I fix the footer so the widget renders again?", { exact: true })
        .waitFor();
      await page.getByRole("button", { name: /Use built-in relative date/ }).click();
      await waitFor("approval to settle after the UI click", async () => {
        const { agent } = await client.fetchAgent(agentId);
        return agent.status === "idle" && agent.pendingPermissions.length === 0;
      });

      await page.getByTestId("workspace-new-tab-button").filter({ visible: true }).first().click();
      await page
        .getByTestId("workspace-new-tab-menu-terminal")
        .filter({ visible: true })
        .first()
        .click();
      const terminal = page.getByTestId("terminal-surface").filter({ visible: true });
      await terminal.waitFor();
      const terminalInfo = await waitFor(
        "the UI-created terminal",
        async () => (await client.listTerminals(cwd, undefined, { workspaceId })).terminals[0],
      );
      const expectTerminalLine = async (line) => {
        try {
          await page.waitForFunction((expected) => {
            const buffer = window.__paseoTerminal?.buffer.active;
            if (!buffer) return false;
            for (let row = 0; row < buffer.length; row++) {
              if (buffer.getLine(row)?.translateToString(true).includes(expected)) return true;
            }
            return false;
          }, line);
        } catch (cause) {
          throw new Error(`Terminal did not render ${line}: ${cause.message}`, { cause });
        }
      };
      const runTerminal = async (suffix, value) => {
        await terminal.click();
        await page.keyboard.type(`printf 'browser-interop-${suffix}:%s\\n' "$((20+${value}))"`);
        await page.keyboard.press("Enter");
        await expectTerminalLine(`browser-interop-${suffix}:${20 + value}`);
      };
      await runTerminal("before", 22);

      const connectedCount = sockets.length;
      assert.ok(connectedCount > 0, "Expected a real daemon WebSocket");
      for (const socket of sockets.slice())
        socket.close({ code: 4012, reason: "Interop reconnect" });
      await waitFor("a replacement browser WebSocket", () => sockets.length > connectedCount);
      const terminalTab = page
        .getByTestId(`workspace-tab-terminal_${terminalInfo.id}`)
        .filter({ visible: true });
      await terminalTab.click();
      // A replacement WebSocket can open before its terminal observation is restored.
      client.sendTerminalInput(terminalInfo.id, {
        type: "input",
        data: "printf 'reconnected-terminal:%s\\n' \"$((6*7))\"\r",
      });
      await expectTerminalLine("reconnected-terminal:42");
      await runTerminal("after", 23);
      await agentTab.click();
      await send("Stream separate Thinking paragraphs.");
      await page.getByText("Done.", { exact: true }).filter({ visible: true }).first().waitFor();
      assert.deepEqual(errors, [], "Unexpected browser console or page errors");
    } catch (cause) {
      const screen = await page
        .locator("body")
        .innerText()
        .catch(() => "");
      throw new Error(
        `Browser journey failed at ${page.url()} (daemon sockets: ${sockets.length}, attempted: ${attemptedSockets.join(", ")})\n${cause.message}\n${screen.slice(0, 1500)}\n${[...errors, ...warnings].slice(-10).join("\n")}`,
        { cause },
      );
    }
  } finally {
    await browser.close();
  }
}
