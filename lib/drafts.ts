export const DRAFT_STORAGE_PREFIX = "atoms:draft:";

export interface DraftScope {
  conversationId?: string | null;
  projectId?: string | null;
}

export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** 会话草稿按会话隔离；未创建会话时按项目（或全局）隔离。 */
export function draftScopeKey(scope: DraftScope): string {
  if (scope.conversationId) return `conv:${scope.conversationId}`;
  return `new:${scope.projectId ?? "global"}`;
}

export function draftStorageKey(scope: DraftScope): string {
  return `${DRAFT_STORAGE_PREFIX}${draftScopeKey(scope)}`;
}

export function browserDraftStorage(): DraftStorage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readDraftKey(key: string, storage: DraftStorage | null): string {
  if (!storage) return "";
  try {
    return storage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

export function writeDraftKey(
  key: string,
  text: string,
  storage: DraftStorage | null,
): void {
  if (!storage) return;
  try {
    if (text.length === 0) storage.removeItem(key);
    else storage.setItem(key, text);
  } catch {
    // localStorage may be unavailable or full; drafts are best-effort.
  }
}

export function clearDraftKey(key: string, storage: DraftStorage | null): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // ignore
  }
}
