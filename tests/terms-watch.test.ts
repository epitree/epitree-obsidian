/**
 * After a sync sends "terms" notes, the plugin asks Epitree what the AI found
 * in them, so a note that gives no words doesn't look like a failed sync.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { EpitreeClient, type HttpRequest, type HttpResponse } from "../src/client";
import type { NoteSource } from "../src/payload";
import { RESULTS_BATCH, SyncEngine, WATCH_DELAYS_MS, type VaultAdapter } from "../src/sync";
import { DEFAULT_SETTINGS, type EpitreeSettings, type NoteIn, type NoteOutcome } from "../src/types";

class FakeVault implements VaultAdapter {
  files = new Map<string, string>();
  markdownPaths() {
    return [...this.files.keys()];
  }
  async read(path: string): Promise<NoteSource | null> {
    const content = this.files.get(path);
    if (content === undefined) return null;
    return {
      path, basename: path.split("/").pop()!.replace(/\.md$/, ""), content,
      frontmatter: null, bodyStart: 0, linkedPaths: [], tags: [],
    };
  }
  name() {
    return "Vault";
  }
}

const allowance = { used: 1, limit: 200, remaining: 199, period: "once" };

let vault: FakeVault;
let settings: EpitreeSettings;
let asked: string[][];
/** What Epitree says about the notes on each question, by the question's number (0 first). */
let outcome: (key: string, question: number) => NoteOutcome | null;
let failWith: number | null;
let slept: number[];
let engine: SyncEngine;

const http = async (request: HttpRequest): Promise<HttpResponse> => {
  if (request.url.endsWith("/notes/results")) {
    if (failWith) return { status: failWith, headers: {}, json: { detail: "Not Found" } };
    const keys = (JSON.parse(request.body!) as { keys: string[] }).keys;
    asked.push(keys);
    const results = keys.map((k) => outcome(k, asked.length - 1)).filter((r): r is NoteOutcome => r !== null);
    return { status: 200, headers: {}, json: { results } };
  }
  const notes = (JSON.parse(request.body!) as { notes: NoteIn[] }).notes;
  const results = notes.map((n) => ({ key: n.key, status: n.mode === "terms" ? "queued" : "added", word_ids: [] }));
  return { status: 200, headers: {}, json: { results, allowance } };
};

beforeEach(() => {
  vault = new FakeVault();
  settings = {
    ...DEFAULT_SETTINGS,
    vaultKey: "v1",
    rules: [
      { folder: "Lectures", mode: "terms", keepFolders: true },
      { folder: "Vocab", mode: "word", keepFolders: true },
    ],
  };
  asked = [];
  outcome = (key) => ({ key, pending: false, word_ids: [] });
  failWith = null;
  slept = [];
  engine = new SyncEngine({
    vault,
    client: new EpitreeClient(http, () => "https://epitree.test", () => "ept_x"),
    settings: () => settings,
    state: { notes: {}, renames: {} },
    saveState: async () => {},
    sleep: async (ms) => {
      slept.push(ms);
    },
  });
});

const raft = { key: "v1/Lectures/Raft.md", title: "Raft" };
const empty = { key: "v1/Lectures/Empty.md", title: "Empty" };

describe("which notes are watched", () => {
  it("remembers only the notes sent for the AI to read", async () => {
    vault.files.set("Lectures/Raft.md", "Raft elects a leader.");
    vault.files.set("Vocab/Tisch.md", "Definition: a table");

    const report = await engine.sync();

    expect(report.queued).toBe(1);
    expect(report.queuedNotes).toEqual([raft]);
  });
});

describe("watchTerms", () => {
  it("asks until the AI has read every note, then says what it found", async () => {
    outcome = (key, question) => {
      if (key === raft.key) return { key, pending: question < 2, word_ids: question < 2 ? [] : [7, 8, 9] };
      return { key, pending: question < 1, word_ids: [] };
    };

    const report = await engine.watchTerms([raft, empty]);

    expect(report).toEqual({ words: 3, found: 1, none: ["Empty"], waiting: 0 });
    expect(slept).toEqual(WATCH_DELAYS_MS.slice(0, 3));
    // A note already read isn't asked about again.
    expect(asked).toEqual([[raft.key, empty.key], [raft.key, empty.key], [raft.key]]);
  });

  it("stops asking after about 4½ minutes and says how many are still being read", async () => {
    outcome = (key) => (key === raft.key ? { key, pending: true, word_ids: [] } : { key, pending: false, word_ids: [1] });

    const report = await engine.watchTerms([raft, empty]);

    expect(report).toEqual({ words: 1, found: 1, none: [], waiting: 1 });
    expect(slept).toEqual(WATCH_DELAYS_MS);
    expect(WATCH_DELAYS_MS.reduce((a, b) => a + b, 0)).toBe(270_000);
  });

  it("drops a note Epitree doesn't have, without a word about it", async () => {
    outcome = (key) => (key === raft.key ? null : { key, pending: false, word_ids: [] });

    expect(await engine.watchTerms([raft, empty])).toEqual({ words: 0, found: 0, none: ["Empty"], waiting: 0 });
    expect(asked).toHaveLength(1);
  });

  it("says nothing to a server that can't answer the question", async () => {
    failWith = 404;
    expect(await engine.watchTerms([raft])).toBeNull();
    expect(slept).toHaveLength(1);
  });

  it("keeps asking after a busy or failed answer", async () => {
    let calls = 0;
    outcome = (key) => ({ key, pending: false, word_ids: [1] });
    const flaky = new SyncEngine({
      vault,
      client: new EpitreeClient(async (request) => {
        calls += 1;
        if (calls === 1) return { status: 429, headers: { "retry-after": "5" }, json: {} };
        if (calls === 2) throw new Error("offline");
        return http(request);
      }, () => "https://epitree.test", () => "ept_x"),
      settings: () => settings,
      state: { notes: {}, renames: {} },
      saveState: async () => {},
      sleep: async (ms) => {
        slept.push(ms);
      },
    });

    expect(await flaky.watchTerms([raft])).toEqual({ words: 1, found: 1, none: [], waiting: 0 });
    expect(calls).toBe(3);
  });

  it("stops when the plugin is turned off", async () => {
    outcome = (key) => ({ key, pending: true, word_ids: [] });
    let alive = true;
    const watching = engine.watchTerms([raft], () => alive);
    alive = false;

    expect(await watching).toBeNull();
    expect(asked).toEqual([]);
  });

  it(`asks about at most ${RESULTS_BATCH} notes at a time`, async () => {
    const many = Array.from({ length: RESULTS_BATCH + 1 }, (_, i) => ({ key: `v1/Lectures/${i}.md`, title: `${i}` }));

    const report = await engine.watchTerms(many);

    expect(asked.map((keys) => keys.length)).toEqual([RESULTS_BATCH, 1]);
    expect(report?.none).toHaveLength(RESULTS_BATCH + 1);
  });
});
