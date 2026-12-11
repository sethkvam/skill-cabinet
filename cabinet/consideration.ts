import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  field,
  laterOrigin,
  readLater,
  type LaterLink,
} from "./later-connector";

type Source = {
  id: string;
  root: string;
  account_id: string;
  base_url: string;
  category_id: string;
  category_name: string;
  revision: number;
  updated_at: string;
};
type Candidate = LaterLink & {
  id: string;
  source_id: string;
  account_id: string;
  category_id: string;
  category_name: string;
  review_state: string;
  notes: string;
  revision: number;
  local_skill_id: string | null;
  verified_hash: string | null;
  first_imported_at: string;
  last_seen_at: string;
};
type LocalSkill = {
  id: string;
  name: string;
  path: string;
  source_url: string | null;
  content_hash: string;
  available: number;
  external: number;
};
type Preview = {
  source: Source;
  items: (LaterLink & { id: string })[];
  expires: number;
};
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const timestamp = () => new Date().toISOString();
const candidateID = (source: Source, url: string) =>
  "candidate-" + hash(JSON.stringify([source.id, source.account_id, url]));

export class ConsiderationConflict extends Error {}

export function createConsideration(db: Database, home: string, origin = "") {
  const previews = new Map<string, Preview>();
  const sourceByID = (id: unknown) => {
    const source = db
      .query<Source, [string]>("SELECT * FROM later_sources WHERE id=?")
      .get(field(id, "a Later source"));
    if (!source) throw new Error("Choose a saved Later connection.");
    return source;
  };
  const candidateByID = (id: unknown) => {
    const row = db
      .query<Candidate, [string]>("SELECT * FROM skill_candidates WHERE id=?")
      .get(field(id, "a candidate"));
    if (!row)
      throw new Error("This candidate no longer exists. Reload the inbox.");
    return row;
  };
  const localSkills = () =>
    db
      .query<LocalSkill, []>(
        "SELECT id,name,path,source_url,content_hash,available,external FROM skills WHERE external=0 AND available=1 ORDER BY name,path",
      )
      .all();
  const laterLink = (
    source: Source,
    row: LaterLink & { category_id?: string },
  ) => {
    const url = new URL("/library", source.base_url);
    // Category views contain every reading state, so marking read after an
    // import does not hide the target. Keep each candidate's original category.
    url.searchParams.set("view", "category");
    url.searchParams.set("category", row.category_id ?? source.category_id);
    url.searchParams.set("item", row.url);
    return url.href;
  };
  function state(sourceID?: string | null) {
    const sources = db
      .query<Source, []>(
        "SELECT * FROM later_sources ORDER BY updated_at DESC,id",
      )
      .all();
    const source = sourceID ? sourceByID(sourceID) : (sources[0] ?? null);
    const items = source
      ? db
          .query<Candidate, [string]>(
            "SELECT * FROM skill_candidates WHERE source_id=? ORDER BY saved_at DESC,id",
          )
          .all(source.id)
      : [];
    const skills = localSkills();
    const baseURL = new URL(origin || "http://127.0.0.1");
    baseURL.port = "8766";
    return {
      sources,
      source,
      defaults: {
        root: join(home, "Library/Application Support/LaterLocal"),
        base_url: baseURL.origin,
      },
      local_skills: skills,
      candidates: items.map((row) => ({
        ...row,
        later_url: laterLink(source!, row),
        local_skill: row.local_skill_id
          ? (skills.find((s) => s.id === row.local_skill_id) ?? null)
          : null,
      })),
    };
  }
  async function inspect(input: Record<string, unknown>) {
    const base_url = laterOrigin(input.base_url);
    const reply = await readLater(input.root);
    return {
      root: reply.root,
      account_id: reply.account_id,
      categories: reply.categories,
      base_url,
    };
  }
  async function saveSource(input: Record<string, unknown>) {
    const base_url = laterOrigin(input.base_url);
    const account = field(input.account_id, "the inspected Later account", 512);
    const category = field(input.category_id, "a category", 512);
    const reply = await readLater(input.root, account, category);
    const id = "later-" + hash(JSON.stringify([reply.root, reply.account_id]));
    const existing = db
      .query<Source, [string]>("SELECT * FROM later_sources WHERE id=?")
      .get(id);
    if (existing && input.revision !== existing.revision)
      throw new ConsiderationConflict(
        "This connection changed in another tab. Reopen its settings before saving.",
      );
    db.query(
      `INSERT INTO later_sources (id,root,account_id,base_url,category_id,category_name,updated_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET base_url=excluded.base_url,
      category_id=excluded.category_id,category_name=excluded.category_name,
      revision=later_sources.revision+1,updated_at=excluded.updated_at`,
    ).run(
      id,
      reply.root,
      account,
      base_url,
      category,
      reply.categories.find((c) => c.id === category)!.name,
      timestamp(),
    );
    return { id };
  }
  async function preview(input: Record<string, unknown>) {
    const source = sourceByID(input.source_id);
    const reply = await readLater(
      source.root,
      source.account_id,
      source.category_id,
    );
    if (sourceByID(source.id).revision !== source.revision)
      throw new ConsiderationConflict("The connection changed. Preview again.");
    const items = reply.links.map((link) => ({
      ...link,
      id: candidateID(source, link.url),
    }));
    for (const [id, entry] of previews)
      if (entry.expires <= Date.now()) previews.delete(id);
    if (previews.size >= 8) previews.delete(previews.keys().next().value!);
    const id = crypto.randomUUID(),
      expires = Date.now() + 10 * 60 * 1000;
    const currentSource = {
      ...source,
      category_name: reply.categories.find((c) => c.id === source.category_id)!
        .name,
    };
    previews.set(id, { source: currentSource, items, expires });
    return {
      preview_id: id,
      expires_at: new Date(expires).toISOString(),
      source: currentSource,
      items: items.map((item) => ({
        ...item,
        later_url: laterLink(source, item),
        existing_state:
          db
            .query<{ review_state: string }, [string]>(
              "SELECT review_state FROM skill_candidates WHERE id=?",
            )
            .get(item.id)?.review_state ?? null,
      })),
    };
  }
  async function importPreview(input: Record<string, unknown>) {
    const id = field(input.preview_id, "an import preview");
    const entry = previews.get(id);
    if (!entry || entry.expires <= Date.now())
      throw new ConsiderationConflict(
        "This import preview expired. Preview the category again.",
      );
    const ids = input.item_ids;
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.some(
        (id) =>
          typeof id !== "string" || !entry.items.some((item) => item.id === id),
      )
    )
      throw new Error("Select links from this preview to import.");
    const selected = entry.items.filter((item) => ids.includes(item.id));
    previews.delete(id);
    const source = sourceByID(entry.source.id);
    if (source.revision !== entry.source.revision)
      throw new ConsiderationConflict(
        "The Later connection changed. Preview again before importing.",
      );
    const reply = await readLater(
      source.root,
      source.account_id,
      source.category_id,
    );
    // Recheck only selected links: unrelated new reading links do not invalidate a preview.
    for (const item of selected) {
      const fresh = reply.links.find((link) => link.url === item.url);
      const { id: _id, ...reviewed } = item;
      if (!fresh || JSON.stringify(fresh) !== JSON.stringify(reviewed))
        throw new ConsiderationConflict(
          "A selected Later link changed or left this category. Preview again before importing.",
        );
    }
    if (sourceByID(source.id).revision !== source.revision)
      throw new ConsiderationConflict(
        "The connection changed while checking Later. Preview again.",
      );
    const categoryName = reply.categories.find(
      (c) => c.id === source.category_id,
    )!.name;
    const now = timestamp();
    let added = 0,
      refreshed = 0;
    db.transaction(() => {
      for (const item of selected) {
        const existing = db
          .query("SELECT 1 FROM skill_candidates WHERE id=?")
          .get(item.id);
        db.query(
          `INSERT INTO skill_candidates
          (id,source_id,account_id,url,title,occurrence_id,saved_at,reading_state,category_id,category_name,first_imported_at,last_seen_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source_id,account_id,url) DO UPDATE SET
          title=excluded.title,occurrence_id=excluded.occurrence_id,saved_at=excluded.saved_at,
          reading_state=excluded.reading_state,category_id=excluded.category_id,
          category_name=excluded.category_name,last_seen_at=excluded.last_seen_at,revision=skill_candidates.revision+1`,
        ).run(
          item.id,
          source.id,
          source.account_id,
          item.url,
          item.title,
          item.occurrence_id,
          item.saved_at,
          item.reading_state,
          source.category_id,
          categoryName,
          now,
          now,
        );
        if (existing) refreshed++;
        else added++;
      }
    })();
    return { added, refreshed, source_id: source.id };
  }
  function review(input: Record<string, unknown>) {
    const row = candidateByID(input.id);
    if (
      !Number.isSafeInteger(input.revision) ||
      input.revision !== row.revision
    )
      throw new ConsiderationConflict(
        "This review changed in another tab or import. Reload the saved review before saving your edits.",
      );
    const reviewState = field(input.review_state, "a review status");
    if (!["new", "reviewing", "dismissed", "adopted"].includes(reviewState))
      throw new Error("Choose a review status.");
    if (typeof input.notes !== "string" || input.notes.length > 20000)
      throw new Error("Keep review notes within 20,000 characters.");
    let local: LocalSkill | null = null;
    if (reviewState === "adopted") {
      if (input.confirm_match !== true)
        throw new Error(
          "Confirm you checked the local definition against the source link.",
        );
      local = localSkills().find((s) => s.id === input.local_skill_id) ?? null;
      if (!local)
        throw new Error(
          "Choose an available local skill after rescanning the collection.",
        );
      let actual = "";
      try {
        actual = createHash("sha256")
          .update(readFileSync(local.path))
          .digest("hex");
      } catch {}
      if (actual !== local.content_hash)
        throw new ConsiderationConflict(
          "The local skill changed or disappeared. Rescan the collection before linking it.",
        );
    }
    db.query(
      `UPDATE skill_candidates SET review_state=?,notes=?,local_skill_id=?,verified_hash=?,revision=revision+1 WHERE id=?`,
    ).run(
      reviewState,
      input.notes,
      local?.id ?? null,
      local?.content_hash ?? null,
      row.id,
    );
    return { id: row.id };
  }
  return { state, inspect, saveSource, preview, importPreview, review };
}
