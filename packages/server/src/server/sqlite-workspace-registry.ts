import type { Logger } from "pino";

import { DatabaseClosedError, type DaemonDatabase } from "./database/index.js";
import {
  existsLegacyWorkspaceRegistry,
  assertWorkspaceRegistryNotMigrated,
  loadWorkspaceRecords,
  retireLegacyWorkspaceRegistry,
  WorkspaceRegistryStorageError,
  workspaceRegistryFiles,
  type WorkspaceRegistryFiles,
} from "./workspace-registry-storage.js";
import {
  isStoredAlike,
  WorkspaceRegistryTable,
  type LegacyImport,
} from "./workspace-registry-table.js";
import { WorkspacePublicationCoordinator } from "./workspace-publication-coordinator.js";
import {
  PersistedWorkspaceRecordSchema,
  type ArchivedWorkspaceQuery,
  type ArchivedWorkspaceRecord,
  type PersistedWorkspaceRecord,
  type WorkspaceArchiveContext,
  type WorkspaceLabelCommit,
  type WorkspaceLabelRegistry,
  type WorkspaceMutation,
  type WorkspaceMutationContext,
  type WorkspaceRegistry,
} from "./workspace-registry.js";

export { workspaceRegistrySchema } from "./workspace-registry-table.js";

/**
 * The workspace registry in `paseo.db`. Only unarchived records are held in memory; archived ones
 * are read when asked for, so the cost of a change does not grow with the history.
 */
export class SqliteWorkspaceRegistry implements WorkspaceRegistry, WorkspaceLabelRegistry {
  private readonly table: WorkspaceRegistryTable;
  private readonly legacyFiles: WorkspaceRegistryFiles;
  private readonly logger: Logger;
  /** Unarchived records in registry order. Null until loaded. */
  private active: Map<string, PersistedWorkspaceRecord> | null = null;
  private loading: Promise<void> | null = null;
  private mutationQueue: Promise<void> = Promise.resolve();
  private mutationsBlockedUntilRestart = false;
  private readonly publication: WorkspacePublicationCoordinator;

  /** `paseoHome` locates the JSON files imported on the first start with `paseo.db`. */
  constructor(options: { database: DaemonDatabase; paseoHome: string; logger: Logger }) {
    this.table = new WorkspaceRegistryTable(options.database);
    this.legacyFiles = workspaceRegistryFiles(options.paseoHome);
    this.logger = options.logger.child({ module: "workspace-registry", component: "workspaces" });
    this.publication = new WorkspacePublicationCoordinator({
      logger: this.logger,
      getCurrent: (workspaceId) => this.get(workspaceId),
    });
  }

  async initialize(): Promise<void> {
    if (this.active) return;
    // A failed load is retried by the next caller.
    this.loading ??= this.load().finally(() => {
      this.loading = null;
    });
    await this.loading;
  }

  async hasPersistedState(): Promise<boolean> {
    if (this.table.count() > 0 || this.table.readLegacyImport() !== null) return true;
    return existsLegacyWorkspaceRegistry(this.legacyFiles);
  }

  async listAll(): Promise<PersistedWorkspaceRecord[]> {
    await this.initialize();
    return this.table.readAll();
  }

  async listActive(): Promise<PersistedWorkspaceRecord[]> {
    await this.initialize();
    return Array.from(this.requireActive().values());
  }

  async countAll(): Promise<number> {
    await this.initialize();
    return this.table.count();
  }

  async listArchived(query: ArchivedWorkspaceQuery): Promise<ArchivedWorkspaceRecord[]> {
    await this.initialize();
    return this.table.readArchived(query);
  }

  async listUntrusted(): Promise<PersistedWorkspaceRecord[]> {
    await this.initialize();
    return this.table.readUntrusted();
  }

  async listByDirectories(directories: readonly string[]): Promise<PersistedWorkspaceRecord[]> {
    await this.initialize();
    return this.table.readByDirectories(directories);
  }

  async listNearDirectories(
    directories: readonly string[],
    options?: { oldestPerPlace?: boolean },
  ): Promise<PersistedWorkspaceRecord[]> {
    await this.initialize();
    return this.table.readNearDirectories(directories, options);
  }

  peekNearDirectories(directories: readonly string[]): PersistedWorkspaceRecord[] | undefined {
    return this.peek(() => this.table.readNearDirectories(directories, { oldestPerPlace: true }));
  }

  /** A synchronous read, or undefined when there is no loaded database to answer it. */
  private peek<T>(read: () => T): T | undefined {
    if (!this.active) return undefined;
    try {
      return read();
    } catch (error) {
      if (error instanceof DatabaseClosedError) return undefined;
      throw error;
    }
  }

  async get(workspaceId: string): Promise<PersistedWorkspaceRecord | null> {
    await this.initialize();
    return this.read(workspaceId);
  }

  peekSync(workspaceId: string): PersistedWorkspaceRecord | null | undefined {
    return this.peek(() => this.read(workspaceId));
  }

  subscribeToMutations(
    listener: (mutation: WorkspaceMutation) => void | Promise<void>,
  ): () => void {
    return this.publication.subscribeToMutations(listener);
  }

  subscribeBeforePublish(listener: (workspaceId: string) => void | Promise<void>): () => void {
    return this.publication.subscribeBeforePublish(listener);
  }

  deferBroadcast(workspaceId: string, token: symbol): void {
    this.publication.deferBroadcast(workspaceId, token);
  }

  async update(
    workspaceId: string,
    updater: (record: PersistedWorkspaceRecord) => PersistedWorkspaceRecord,
  ): Promise<PersistedWorkspaceRecord | null> {
    const updated = await this.mutate(() => {
      const existing = this.read(workspaceId);
      if (!existing) return null;
      // A copy: an updater may edit the record it is given, and the write may then fail.
      const record = PersistedWorkspaceRecordSchema.parse(updater(structuredClone(existing)));
      const changed = !isStoredAlike(existing, record);
      if (changed) this.writeRows([record]);
      return { record, changed };
    });
    if (!updated) return null;
    await this.publication.afterUpdate(workspaceId, updated.record, updated.changed);
    return updated.record;
  }

  async upsert(
    record: PersistedWorkspaceRecord,
    context?: WorkspaceMutationContext,
  ): Promise<void> {
    await this.publication.upsert(record, () => this.persist(record), context);
  }

  async publishUpsert(
    record: PersistedWorkspaceRecord,
    context?: Omit<WorkspaceMutationContext, "publish">,
  ): Promise<void> {
    await this.publication.publishUpsert(record, context);
  }

  isPublicationDeferred(workspaceId: string): boolean {
    return this.publication.isPublicationDeferred(workspaceId);
  }

  isBroadcastDeferred(workspaceId: string): boolean {
    return this.publication.isBroadcastDeferred(workspaceId);
  }

  waitForDeferredPublication(workspaceId: string): Promise<boolean> {
    return this.publication.waitForDeferredPublication(workspaceId);
  }

  async archive(
    workspaceId: string,
    archivedAt: string,
    context?: WorkspaceArchiveContext,
  ): Promise<boolean> {
    const workspace = await this.mutate(() => {
      const existing = this.read(workspaceId);
      if (!existing || existing.archivedAt) return null;
      const archived = PersistedWorkspaceRecordSchema.parse({
        ...existing,
        updatedAt: archivedAt,
        archivedAt,
        head: context?.head,
        ...(context?.autoArchivedChangeRequestUrl
          ? { autoArchivedChangeRequestUrl: context.autoArchivedChangeRequestUrl }
          : {}),
      });
      this.writeRows([archived]);
      return archived;
    });
    if (!workspace) return false;
    await this.publication.publishTerminalMutation({
      kind: "archive",
      workspaceId,
      workspace,
      ...(context?.caller ? { caller: context.caller } : {}),
    });
    return true;
  }

  async remove(workspaceId: string): Promise<void> {
    const workspace = await this.mutate(() => {
      const existing = this.read(workspaceId);
      if (!existing) return null;
      this.table.delete(workspaceId);
      this.requireActive().delete(workspaceId);
      return existing;
    });
    if (!workspace) return;
    await this.publication.publishTerminalMutation({ kind: "remove", workspaceId, workspace });
  }

  async commitWorkspaceLabelMutation<TResult>(
    input: WorkspaceLabelCommit<TResult>,
  ): Promise<TResult> {
    let changed: PersistedWorkspaceRecord[] = [];
    const result = await this.mutate(async () => {
      const staged = input.stage({
        get: (workspaceId) => this.read(workspaceId) ?? undefined,
        labeled: () => this.table.readLabeled(),
      });
      changed = staged.updates.flatMap(({ workspaceId, labels, updatedAt }) => {
        const current = this.read(workspaceId);
        if (!current) return [];
        return [PersistedWorkspaceRecordSchema.parse({ ...current, labels, updatedAt })];
      });
      if (changed.length === 0 && !staged.forcePersist) return staged.result;
      await input.beforeWorkspaceWrite();
      const show = changed.length > 0 ? this.writeUnshown(changed) : undefined;
      await input.afterWorkspaceWrite();
      show?.();
      input.afterCommit();
      return staged.result;
    });
    if (input.publish !== false) {
      await this.publication.publishUpserts(changed);
    }
    return result;
  }

  blockAllMutationsUntilRestart(): void {
    this.mutationsBlockedUntilRestart = true;
  }

  private async load(): Promise<void> {
    const imported = this.table.readLegacyImport() ?? (await this.importLegacyRecords());
    await this.retireLegacyFiles(imported);
    this.active = byWorkspaceId(this.table.readActive());
  }

  // COMPAT(workspaceRegistryJsonImport): added in v0.23.0, remove after 2027-06-22 once no host
  // upgrades from a daemon that kept workspaces in JSON.
  private async importLegacyRecords(): Promise<LegacyImport> {
    const { filePath } = this.legacyFiles;
    await assertWorkspaceRegistryNotMigrated(filePath);
    const legacy = await loadWorkspaceRecords({
      ...this.legacyFiles,
      schema: PersistedWorkspaceRecordSchema,
    });
    const records = legacy.found ? legacy.records : [];
    const marker: LegacyImport = { importedCount: records.length, legacyFiles: "pending" };
    try {
      this.table.importLegacy(records, marker);
    } catch (error) {
      throw new WorkspaceRegistryStorageError(filePath, "write_failed", { cause: error });
    }
    if (legacy.found) {
      this.logger.info(
        { records: records.length },
        "Imported the workspace registry into paseo.db",
      );
    }
    return marker;
  }

  // The database is authoritative from the import on, so a failure here only delays the cleanup.
  private async retireLegacyFiles(imported: LegacyImport): Promise<void> {
    try {
      await retireLegacyWorkspaceRegistry(this.legacyFiles, imported.legacyFiles);
      if (imported.legacyFiles === "retired") return;
      this.table.markLegacyImport({ ...imported, legacyFiles: "retired" });
    } catch (error) {
      this.logger.warn(
        { err: error },
        "Failed to retire the legacy workspace registry files; retrying on the next start",
      );
    }
  }

  private requireActive(): Map<string, PersistedWorkspaceRecord> {
    if (!this.active) throw new Error("Workspace registry is not initialized");
    return this.active;
  }

  private read(workspaceId: string): PersistedWorkspaceRecord | null {
    return this.requireActive().get(workspaceId) ?? this.table.get(workspaceId);
  }

  private async persist(record: PersistedWorkspaceRecord): Promise<void> {
    const parsed = PersistedWorkspaceRecordSchema.parse(record);
    await this.mutate(() => this.writeRows([parsed]));
  }

  private writeRows(records: readonly PersistedWorkspaceRecord[]): void {
    const active = this.requireActive();
    // A record coming back from the archive belongs at its old place in registry order.
    const restores = records.some(
      (record) =>
        !record.archivedAt && !active.has(record.workspaceId) && this.table.has(record.workspaceId),
    );
    this.table.write(records);
    if (restores) this.active = byWorkspaceId(this.table.readActive());
    else this.showActive(records);
  }

  /** Writes label changes that no read sees until the returned step runs. */
  private writeUnshown(records: readonly PersistedWorkspaceRecord[]): () => void {
    const show = this.table.writeUnshown(records);
    return () => {
      show();
      this.showActive(records);
    };
  }

  private showActive(records: readonly PersistedWorkspaceRecord[]): void {
    const active = this.requireActive();
    for (const record of records) {
      if (record.archivedAt) active.delete(record.workspaceId);
      else active.set(record.workspaceId, record);
    }
  }

  private async mutate<TResult>(run: () => TResult | Promise<TResult>): Promise<TResult> {
    const previous = this.mutationQueue;
    let release!: () => void;
    this.mutationQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      await this.initialize();
      if (this.mutationsBlockedUntilRestart) {
        throw new Error("Workspace registry mutations are blocked until daemon restart");
      }
      return await run();
    } finally {
      release();
    }
  }
}

function byWorkspaceId(
  records: readonly PersistedWorkspaceRecord[],
): Map<string, PersistedWorkspaceRecord> {
  return new Map(records.map((record) => [record.workspaceId, record]));
}
