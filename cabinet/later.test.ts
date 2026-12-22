import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createConsideration } from "./consideration";
import { collectorCall, laterOrigin, readLater } from "./later-connector";
import { catalogState, openCatalog, saveProfile } from "./catalog";
import { laterFixture } from "./fixtures/later";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
async function fixture() {
  const f = await laterFixture();
  cleanup.push(f.close);
  return f;
}
async function connected(f: Awaited<ReturnType<typeof fixture>>) {
  const manager = createConsideration(f.db, f.home);
  const input = {
    root: f.root,
    base_url: "https://example.ts.net:8766",
    account_id: f.state.account,
    category_id: "skills",
  };
  const { id } = await manager.saveSource(input);
  return { manager, input, id };
}
async function importAll(
  manager: ReturnType<typeof createConsideration>,
  id: string,
) {
  const preview = await manager.preview({ source_id: id });
  return manager.importPreview({
    preview_id: preview.preview_id,
    item_ids: preview.items.map((item) => item.id),
  });
}

test("Later selection preserves exact URLs, dates and latest resends while excluding texts and unrelated categories", async () => {
  const f = await fixture();
  const snapshot = await readLater(f.root, f.state.account, "skills");
  expect(snapshot.links).toHaveLength(2);
  expect(snapshot.links[0]).toMatchObject({
    url: "https://example.com/skills",
    occurrence_id: "resend",
    saved_at: "2026-09-30T00:00:00.000Z",
    reading_state: "unread",
  });
  expect(JSON.stringify(snapshot)).not.toMatch(/PRIVATE|sourceMessageID|notes/);
  expect(f.requests.map((r) => r.command)).toEqual(["identity", "occurrences"]);
  expect(f.requests[1].expectedAccountID).toBe(f.state.account);
  f.state.categories[0].name = "Renamed skill category";
  expect(
    (await readLater(f.root, f.state.account, "skills")).links,
  ).toHaveLength(2);
  await expect(readLater(f.root, f.state.account, "missing")).rejects.toThrow(
    "no longer exists",
  );
});

test("socket transport rejects public sockets, malformed, truncated, oversized and stalled replies", async () => {
  const f = await fixture();
  chmodSync(join(f.root, "library.sock"), 0o666);
  await expect(collectorCall(f.root, "identity")).rejects.toThrow(
    "private collector",
  );
  chmodSync(join(f.root, "library.sock"), 0o600);
  for (const mode of ["malformed", "truncated"]) {
    f.state.mode = mode;
    await expect(collectorCall(f.root, "identity")).rejects.toThrow();
  }
  f.state.mode = "normal";
  await expect(
    collectorCall(f.root, "identity", undefined, { bytes: 8, timeout: 1000 }),
  ).rejects.toThrow("too large");
  f.state.mode = "silent";
  await expect(
    collectorCall(f.root, "identity", undefined, { bytes: 1024, timeout: 25 }),
  ).rejects.toThrow("too long");
});

test("idempotent imports keep reviews and notes separate from catalog and activation selections", async () => {
  const f = await fixture();
  const before = catalogState(f.db);
  const laterBefore = JSON.stringify(f.state);
  const settings = join(f.home, ".codex", "config.toml");
  mkdirSync(join(f.home, ".codex"), { recursive: true });
  const settingsBefore =
    '# Retain host settings exactly.\nmodel = "fixture-model"\n';
  writeFileSync(settings, settingsBefore);
  const { manager, id } = await connected(f);
  expect(await importAll(manager, id)).toMatchObject({
    added: 2,
    refreshed: 0,
  });
  expect(JSON.stringify(f.state)).toBe(laterBefore);
  let item = manager.state(id).candidates[0];
  manager.review({
    id: item.id,
    revision: item.revision,
    review_state: "dismissed",
    notes: "Wait until useful.",
  });
  f.state.items[1].occurrenceID = "latest-resend";
  f.state.items[1].latestDate += 86400;
  expect(await importAll(manager, id)).toMatchObject({
    added: 0,
    refreshed: 2,
  });
  const after = manager.state(id);
  expect(after.candidates).toHaveLength(2);
  item = after.candidates[0];
  expect(item).toMatchObject({
    review_state: "dismissed",
    notes: "Wait until useful.",
    occurrence_id: "latest-resend",
  });
  expect(item.later_url).toContain("view=category&category=skills&item=");
  expect(JSON.stringify(after.candidates)).not.toMatch(
    /PRIVATE|sourceMessageID|textBody/,
  );
  expect(catalogState(f.db)).toEqual(before);
  expect(readFileSync(settings, "utf8")).toBe(settingsBefore);
  expect(() =>
    saveProfile(f.db, {
      name: "Invalid candidate",
      agent: "codex",
      scope: "global",
      skill_ids: [item.id],
    }),
  ).toThrow("Unknown skill");
  expect(
    f.requests.every((r) => ["identity", "occurrences"].includes(r.command)),
  ).toBe(true);
});

test("preview is bounded to selected IDs, expires, rejects replay, and rechecks account, membership and source changes", async () => {
  const f = await fixture();
  const { manager, id, input } = await connected(f);
  let preview = await manager.preview({ source_id: id });
  await expect(
    manager.importPreview({
      preview_id: preview.preview_id,
      item_ids: ["forged"],
    }),
  ).rejects.toThrow("Select links");
  await manager.importPreview({
    preview_id: preview.preview_id,
    item_ids: [preview.items[0].id],
  });
  await expect(
    manager.importPreview({
      preview_id: preview.preview_id,
      item_ids: [preview.items[0].id],
    }),
  ).rejects.toThrow("expired");
  expect(manager.state(id).candidates).toHaveLength(1);
  preview = await manager.preview({ source_id: id });
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 600001);
  try {
    await expect(
      manager.importPreview({
        preview_id: preview.preview_id,
        item_ids: [preview.items[0].id],
      }),
    ).rejects.toThrow("expired");
  } finally {
    clock.mockRestore();
  }
  preview = await manager.preview({ source_id: id });
  f.state.account = "different-account";
  await expect(
    manager.importPreview({
      preview_id: preview.preview_id,
      item_ids: [preview.items[0].id],
    }),
  ).rejects.toThrow("account changed");
  f.state.account = input.account_id;
  preview = await manager.preview({ source_id: id });
  const assignments = f.state.assignments;
  f.state.assignments = assignments.filter(
    (a) => a.url !== preview.items[0].url,
  );
  await expect(
    manager.importPreview({
      preview_id: preview.preview_id,
      item_ids: [preview.items[0].id],
    }),
  ).rejects.toThrow("left this category");
  f.state.assignments = assignments;
  preview = await manager.preview({ source_id: id });
  await manager.saveSource({ ...input, revision: 0, category_id: "other" });
  await expect(
    manager.importPreview({
      preview_id: preview.preview_id,
      item_ids: [preview.items[0].id],
    }),
  ).rejects.toThrow("connection changed");
  expect(manager.state(id).candidates).toHaveLength(1);
});

test("sources with the same local account remain isolated and stale account replies fail", async () => {
  const first = await fixture(),
    second = await fixture();
  const manager = createConsideration(first.db, first.home);
  const input = {
    base_url: "http://127.0.0.1:8766",
    account_id: first.state.account,
    category_id: "skills",
  };
  const a = await manager.saveSource({ ...input, root: first.root });
  const b = await manager.saveSource({ ...input, root: second.root });
  expect(a.id).not.toBe(b.id);
  await importAll(manager, a.id);
  expect(manager.state(b.id).candidates).toHaveLength(0);
  await importAll(manager, b.id);
  expect(manager.state(a.id).candidates[0].id).not.toBe(
    manager.state(b.id).candidates[0].id,
  );
  first.state.replyAccount = "wrong-account";
  await expect(manager.preview({ source_id: a.id })).rejects.toThrow(
    "account changed",
  );
});

test("review conflicts preserve notes, and adoption needs an explicitly confirmed current local definition", async () => {
  const f = await fixture();
  const { manager, id } = await connected(f);
  await importAll(manager, id);
  let state = manager.state(id),
    item = state.candidates[0];
  const review = {
    id: item.id,
    revision: item.revision,
    review_state: "reviewing",
    notes: "First tab",
  };
  manager.review(review);
  expect(() => manager.review({ ...review, notes: "Second tab" })).toThrow(
    "another tab",
  );
  item = manager.state(id).candidates[0];
  const adopted = {
    id: item.id,
    revision: item.revision,
    review_state: "adopted",
    notes: item.notes,
    local_skill_id: state.local_skills[0].id,
    confirm_match: false,
  };
  expect(() => manager.review(adopted)).toThrow("Confirm");
  const original = readFileSync(f.skill, "utf8");
  writeFileSync(f.skill, original + "Changed after scanning");
  expect(() => manager.review({ ...adopted, confirm_match: true })).toThrow(
    "changed or disappeared",
  );
  writeFileSync(f.skill, original);
  manager.review({ ...adopted, confirm_match: true });
  item = manager.state(id).candidates[0];
  expect(item.review_state).toBe("adopted");
  expect(item.local_skill?.name).toBe("fixture-skill");
  expect(item.notes).toBe("First tab");
});

test("HTTP consideration routes retain host/origin/header boundaries and never fetch user-provided web addresses", async () => {
  const f = await fixture();
  const origin = "http://127.0.0.1:4317";
  const post = (headers: Record<string, string> = {}) =>
    f.handler(
      new Request(origin + "/api/later/inspect", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
          ...headers,
        },
        body: JSON.stringify({
          root: f.root,
          base_url: "http://127.0.0.1:8766",
        }),
      }),
    );
  expect((await post()).status).toBe(403);
  expect(
    (await post({ "X-Skill-Catalog": "1", Origin: "https://example.com" }))
      .status,
  ).toBe(403);
  expect(f.requests).toHaveLength(0);
  expect((await post({ "X-Skill-Catalog": "1" })).status).toBe(200);
  expect(
    (await f.handler(new Request("http://evil.example/api/consideration")))
      .status,
  ).toBe(403);
  expect(() => laterOrigin("javascript:alert(1)")).toThrow();
  expect(() => laterOrigin("https://user:password@example.ts.net")).toThrow(); // betterleaks:allow
  expect(() => laterOrigin("https://public.example.com")).toThrow();
});

test("schema version 2 upgrades without changing saved profiles and persists imported reviews", async () => {
  const f = await fixture();
  const before = catalogState(f.db);
  f.db.run(
    "DROP TABLE skill_candidates; DROP TABLE later_sources; PRAGMA user_version=2;",
  );
  const upgraded = openCatalog(f.dbPath);
  try {
    expect(catalogState(upgraded)).toEqual(before);
    expect(upgraded.query("PRAGMA user_version").get()).toEqual({
      user_version: 7,
    });
    const manager = createConsideration(upgraded, f.home);
    const { id } = await manager.saveSource({
      root: f.root,
      base_url: "http://localhost:8766",
      account_id: f.state.account,
      category_id: "skills",
    });
    await importAll(manager, id);
    const item = manager.state(id).candidates[0];
    manager.review({
      id: item.id,
      revision: item.revision,
      review_state: "reviewing",
      notes: "Persist this review",
    });
  } finally {
    upgraded.close();
  }
  const reopened = openCatalog(f.dbPath);
  try {
    expect(
      createConsideration(reopened, f.home).state().candidates[0].notes,
    ).toBe("Persist this review");
  } finally {
    reopened.close();
  }
});
