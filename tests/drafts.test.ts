import { describe, expect, it } from "vitest";
import {
  DRAFT_STORAGE_PREFIX,
  clearDraftKey,
  draftScopeKey,
  draftStorageKey,
  readDraftKey,
  writeDraftKey,
  type DraftStorage,
} from "@/lib/drafts";

function memoryStorage(): DraftStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}

describe("draft storage keys", () => {
  it("isolates drafts by conversation, then by project, then globally", () => {
    expect(draftScopeKey({ conversationId: "conv_1", projectId: "prj_1" })).toBe(
      "conv:conv_1",
    );
    expect(draftScopeKey({ conversationId: "conv_2", projectId: null })).toBe(
      "conv:conv_2",
    );
    expect(draftScopeKey({ conversationId: null, projectId: "prj_1" })).toBe(
      "new:prj_1",
    );
    expect(draftScopeKey({ conversationId: null, projectId: null })).toBe(
      "new:global",
    );
    expect(draftStorageKey({ conversationId: "conv_1" })).toBe(
      `${DRAFT_STORAGE_PREFIX}conv:conv_1`,
    );
  });
});

describe("draft storage", () => {
  it("writes, reads and clears values", () => {
    const storage = memoryStorage();
    writeDraftKey("atoms:draft:conv:1", "草稿内容", storage);
    expect(readDraftKey("atoms:draft:conv:1", storage)).toBe("草稿内容");
    writeDraftKey("atoms:draft:conv:1", "", storage);
    expect(readDraftKey("atoms:draft:conv:1", storage)).toBe("");
    expect(storage.values.has("atoms:draft:conv:1")).toBe(false);

    writeDraftKey("atoms:draft:conv:2", "另一条", storage);
    clearDraftKey("atoms:draft:conv:2", storage);
    expect(storage.values.has("atoms:draft:conv:2")).toBe(false);
  });

  it("never throws when storage is unavailable", () => {
    const broken: DraftStorage = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readDraftKey("k", null)).toBe("");
    expect(readDraftKey("k", broken)).toBe("");
    expect(() => writeDraftKey("k", "v", broken)).not.toThrow();
    expect(() => clearDraftKey("k", broken)).not.toThrow();
  });
});
