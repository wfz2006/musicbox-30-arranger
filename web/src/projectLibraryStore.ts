import {
  decodeProjectFile,
  encodeProjectFile,
  loadRecentProject,
  openProjectDatabase,
  PROJECT_STORE_NAME,
  ProjectFormatError,
  type ProjectContent,
  type ProjectEditorPosition,
  type ProjectNamedVersion,
  type ProjectV1,
} from "./projectStore";

const ITEM_PREFIX = "library:project:";
const RECENT_POINTER = "library:active";
const MIGRATED_KEY = "library:migrated";

export interface LibraryProjectEntry {
  id: string;
  title: string;
  updatedAt: string;
  openedAt: number;
  archived: boolean;
  position?: ProjectEditorPosition;
  noteCount?: number;
  totalQ?: string;
  measureCount?: number;
}

interface StoredEntry extends LibraryProjectEntry {
  file: Blob;
}

interface ActivePointer {
  id: string;
  openedAt: number;
}

const itemKey = (id: string) => ITEM_PREFIX + id;

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("读取或写入本地项目库失败。"));
  });
}

async function transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => Promise<T>): Promise<T> {
  const db = await openProjectDatabase();
  try {
    const tx = db.transaction(PROJECT_STORE_NAME, mode);
    const completed = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("本地项目库写入已中止。"));
    });
    const [result] = await Promise.all([run(tx.objectStore(PROJECT_STORE_NAME)), completed]);
    return result;
  } finally {
    db.close();
  }
}

function getEntry(store: IDBObjectStore, id: string): Promise<StoredEntry | undefined> {
  return requestValue(store.get(itemKey(id)));
}

function listEntries(): Promise<StoredEntry[]> {
  return transaction("readonly", store => requestValue(store.getAll(IDBKeyRange.bound(ITEM_PREFIX, ITEM_PREFIX + "\uffff"))));
}

function requireName(raw: string): string {
  const value = raw.trim().slice(0, 100);
  if (!value) throw new Error("请输入名称。");
  return value;
}

function versionSnapshot(project: ProjectV1): ProjectContent {
  const { named_versions: _versions, ...content } = project;
  return content;
}

function newVersion(project: ProjectV1, name: string, restoredFrom?: string): ProjectNamedVersion {
  return {
    id: crypto.randomUUID(),
    name: requireName(name),
    created_at: new Date().toISOString(),
    snapshot: versionSnapshot(project),
    ...(restoredFrom ? { restored_from: restoredFrom } : {}),
  };
}

export function appendProjectVersion(project: ProjectV1, name: string): ProjectV1 {
  return { ...project, named_versions: [...(project.named_versions ?? []), newVersion(project, name)] };
}

export function restoreProjectVersion(project: ProjectV1, id: string): ProjectV1 {
  const version = project.named_versions?.find(item => item.id === id);
  if (!version) throw new Error("该命名版本已经不可用。");
  const restored = {
    ...version.snapshot,
    project_id: project.project_id,
    title: project.title,
    updated_at: new Date().toISOString(),
  };
  return {
    ...restored,
    named_versions: [
      ...(project.named_versions ?? []),
      newVersion(project, "恢复前的工作稿"),
      newVersion(restored, `恢复自 ${version.name}`, version.id),
    ],
  };
}

async function writeProject(project: ProjectV1, onlyIfMissing = false): Promise<void> {
  const file = await encodeProjectFile(project);
  const id = project.project_id;
  await transaction("readwrite", async store => {
    const previous = await getEntry(store, id);
    if (onlyIfMissing && previous) return;
    const active: ActivePointer | undefined = await requestValue(store.get(RECENT_POINTER));
    const entry: StoredEntry = {
      id,
      title: project.title,
      updatedAt: project.updated_at,
      openedAt: active?.id === id ? active.openedAt : previous?.openedAt ?? (Date.parse(project.updated_at) || 0),
      archived: previous?.archived ?? false,
      position: project.editor_position,
      noteCount: project.active_revision.score.events.length,
      totalQ: project.active_revision.score.total_q,
      measureCount: project.active_revision.score.measures.length,
      file,
    };
    await requestValue(store.put(entry, itemKey(id)));
  });
}

// Each project has its own write order. The active pointer is only written by opening a project.
const writes = new Map<string, Promise<unknown>>();

function queueProjectWrite<T>(id: string, action: () => Promise<T>): Promise<T> {
  const current = (writes.get(id) ?? Promise.resolve()).catch(() => {}).then(action);
  writes.set(id, current);
  const release = () => { if (writes.get(id) === current) writes.delete(id); };
  void current.then(release, release);
  return current;
}

export function saveLibraryProject(project: ProjectV1): Promise<void> {
  return queueProjectWrite(project.project_id, () => writeProject(project));
}

let migration: Promise<void> | undefined;

function migrateLegacyDraft(): Promise<void> {
  if (!migration) {
    migration = (async () => {
      const alreadyMigrated = await transaction("readonly", async store => requestValue(store.get(MIGRATED_KEY)));
      if (alreadyMigrated) return;
      const recent = await loadRecentProject();
      if (recent) await queueProjectWrite(recent.project_id, () => writeProject(recent, true));
      await transaction("readwrite", async store => { await requestValue(store.put(true, MIGRATED_KEY)); });
    })().catch(error => {
      migration = undefined;
      throw error;
    });
  }
  return migration;
}

let activationOrder = Promise.resolve();

export function noteLibraryOpened(id: string): Promise<void> {
  const openedAt = Date.now();
  const next = activationOrder.then(() => transaction("readwrite", async store => {
    await requestValue(store.put({ id, openedAt } satisfies ActivePointer, RECENT_POINTER));
    const entry = await getEntry(store, id);
    if (entry) await requestValue(store.put({ ...entry, openedAt }, itemKey(id)));
  }));
  activationOrder = next.catch(() => {});
  return next;
}

export async function listLibraryProjects(): Promise<LibraryProjectEntry[]> {
  await migrateLegacyDraft();
  const items = await listEntries();
  return items.map(({ file: _file, ...entry }) => entry)
    .sort((a, b) => b.openedAt - a.openedAt || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
}

async function decodeEntry(entry: StoredEntry): Promise<ProjectV1> {
  const project = await decodeProjectFile(entry.file);
  return { ...project, project_id: entry.id, title: entry.title, updated_at: entry.updatedAt };
}

export async function getLibraryProject(id: string): Promise<ProjectV1 | null> {
  await migrateLegacyDraft();
  // A failed save leaves the last committed content available.
  await writes.get(id)?.catch(() => {});
  const entry = await transaction("readonly", store => getEntry(store, id));
  return entry ? decodeEntry(entry) : null;
}

export async function loadLastLibraryProject(): Promise<ProjectV1 | null> {
  await migrateLegacyDraft();
  await activationOrder;
  const active: ActivePointer | undefined = await transaction("readonly", async store => requestValue(store.get(RECENT_POINTER)));
  const ordered = (await listLibraryProjects()).filter(entry => !entry.archived);
  const latest = ordered.findIndex(entry => entry.id === active?.id);
  if (latest > 0) ordered.unshift(...ordered.splice(latest, 1));
  for (const entry of ordered) {
    try {
      const project = await getLibraryProject(entry.id);
      if (project) return project;
    } catch (error) {
      if (!(error instanceof ProjectFormatError)) throw error;
    }
  }
  return null;
}

function updateEntry(id: string, patch: Partial<Pick<StoredEntry, "title" | "archived">>): Promise<void> {
  return queueProjectWrite(id, () => transaction("readwrite", async store => {
    const entry = await getEntry(store, id);
    if (!entry) throw new Error("项目库中没有找到该工程。");
    await requestValue(store.put({ ...entry, ...patch, updatedAt: new Date().toISOString() }, itemKey(id)));
  }));
}

export function renameLibraryProject(id: string, title: string): Promise<void> {
  return updateEntry(id, { title: requireName(title) });
}

export function archiveLibraryProject(id: string): Promise<void> {
  return updateEntry(id, { archived: true });
}

export function restoreLibraryProject(id: string): Promise<void> {
  return updateEntry(id, { archived: false });
}

export async function copyLibraryProject(id: string): Promise<ProjectV1> {
  const project = await getLibraryProject(id);
  if (!project) throw new Error("找不到要复制的工程。");
  const copy = {
    ...project,
    project_id: `proj_${crypto.randomUUID()}`,
    title: `${project.title}（副本）`,
    updated_at: new Date().toISOString(),
  };
  await saveLibraryProject(copy);
  return copy;
}
