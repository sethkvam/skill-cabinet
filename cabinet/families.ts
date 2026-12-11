import type { Database } from "bun:sqlite";

type Row = Record<string, any>;

// Copies of one skill form a family. Within a family, an uncustomized copy is
// superseded when another copy is identical or provably newer. Customized copies
// stay listed. Everything here is derived from scan and update-check evidence.
export function familyKey(s: Row): string {
  const plugin = s.path.match(
    /\/plugins\/cache\/([^/]+)\/([^/]+)\/[^/]+\/skills\/.+\/SKILL\.md$/,
  );
  if (plugin) return `plugin:${plugin[1]}/${plugin[2]}:${s.name}`;
  if (s.external) return `provider:${s.origin}:${s.name}`;
  return `skill:${s.source ?? ""}:${s.name}`;
}

const SEMVER = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/;
function compareVersions(a: unknown, b: unknown): number | null {
  const ma = typeof a === "string" ? a.match(SEMVER) : null;
  const mb = typeof b === "string" ? b.match(SEMVER) : null;
  if (!ma || !mb) return null;
  for (let i = 1; i <= 3; i++) {
    const d = Number(ma[i] ?? 0) - Number(mb[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

const label = (s: Row, home: string) =>
  s.path.replace(home + "/", "~/").replace(/\/SKILL\.md$/, "");

/** Returns [order, basis]: 1 when a is newer, 0 when identical, null when unknown. */
export function compareCopies(
  a: Row,
  b: Row,
  status: Map<string, Row>,
): [number | null, string] {
  if (a.folder_hash && a.folder_hash === b.folder_hash)
    return [0, "identical files"];
  const declared = compareVersions(a.version, b.version);
  if (declared) return [declared, "declared version"];
  const pkg = compareVersions(a.package_version, b.package_version);
  if (pkg) return [pkg, "plugin package version"];
  const sa = status.get(a.id)?.state,
    sb = status.get(b.id)?.state;
  if (sa === "current" && sb === "update")
    return [1, "the update check found it matches upstream"];
  if (sa === "update" && sb === "current")
    return [-1, "the update check found it matches upstream"];
  return [null, ""];
}

// Higher scores are preferred as the representative of identical copies.
function preference(s: Row, exposed: Map<string, Row[]>) {
  const rows = exposed.get(s.id) ?? [];
  return (
    (rows.some((e) => e.scope === "global") ? 8 : 0) +
    (rows.length ? 4 : 0) +
    (s.origin === "project local" ? 0 : 2) +
    (s.customization === "upstream" ? 1 : 0)
  );
}

export function assignFamilies(db: Database) {
  const home =
    (db.query("SELECT value FROM meta WHERE key='home'").get() as Row)?.value ??
    "";
  const skills = db
    .query("SELECT * FROM skills WHERE available=1")
    .all() as Row[];
  const exposed = new Map<string, Row[]>();
  for (const e of db.query("SELECT * FROM exposures").all() as Row[])
    exposed.set(e.skill_id, [...(exposed.get(e.skill_id) ?? []), e]);
  // Local copies with no recorded provenance join the one sourced family of the same name.
  const sourced = new Map<string, Row[]>();
  for (const s of skills)
    if (!s.external && s.source)
      sourced.set(s.name, [...(sourced.get(s.name) ?? []), s]);
  const families = new Map<string, Row[]>();
  const assigned = new Map<string, Row>();
  for (const s of skills) {
    let key = familyKey(s),
      familySource: string | null = null,
      familyPath: string | null = null;
    if (!s.external && !s.source) {
      const sources = [
        ...new Set((sourced.get(s.name) ?? []).map((o) => o.source)),
      ];
      if (sources.length === 1) {
        const sibling = sourced.get(s.name)!.find((o) => o.upstream_path) ??
          sourced.get(s.name)![0];
        key = `skill:${sources[0]}:${s.name}`;
        familySource = sources[0];
        familyPath = sibling.upstream_path ?? null;
      }
    }
    families.set(key, [...(families.get(key) ?? []), s]);
    assigned.set(s.id, { key, familySource, familyPath });
  }
  // Update-check results apply only while their key matches; unknown copies key on content.
  const keyFor = (s: Row, a: Row) =>
    s.customization === "unknown" && a.familySource
      ? ["inferred", a.familySource, a.familyPath, s.folder_hash].join("|")
      : s.upstream_key;
  const status = new Map<string, Row>();
  for (const u of db.query("SELECT * FROM upstream_status").all() as Row[]) {
    const s = skills.find((x) => x.id === u.skill_id);
    if (s && u.upstream_key === keyFor(s, assigned.get(s.id)!))
      status.set(u.skill_id, u);
  }
  const superseded = new Map<string, { by: string; basis: string }>();
  for (const members of families.values()) {
    if (members.length < 2) continue;
    for (const b of members) {
      const uncustomized =
        b.customization === "upstream" ||
        b.customization === "provider" ||
        status.get(b.id)?.exact === 1;
      let best: { by: Row; basis: string } | null = null;
      for (const a of members) {
        if (a.id === b.id) continue;
        const [order, why] = compareCopies(a, b, status);
        const wins =
          (order === 0 &&
            (preference(a, exposed) > preference(b, exposed) ||
              (preference(a, exposed) === preference(b, exposed) &&
                a.path < b.path))) ||
          (order === 1 && uncustomized);
        if (wins && (!best || order === 1))
          best = {
            by: a,
            basis:
              order === 0
                ? `Same files as ${label(a, home)}.`
                : `Older than ${label(a, home)} (${why}) and has no local edits.`,
          };
      }
      if (best) superseded.set(b.id, { by: best.by.id, basis: best.basis });
    }
  }
  // Point every superseded copy at the family's final representative.
  const root = (id: string) => {
    let current = id;
    for (let i = 0; i < 10 && superseded.has(current); i++)
      current = superseded.get(current)!.by;
    return current;
  };
  const update = db.query(
    "UPDATE skills SET family=?,family_source=?,family_path=?,superseded_by=?,superseded_basis=?,upstream_key=? WHERE id=?",
  );
  db.transaction(() => {
    db.run(
      "UPDATE skills SET family=NULL,superseded_by=NULL,superseded_basis=NULL WHERE available=0",
    );
    for (const s of skills) {
      const a = assigned.get(s.id)!,
        sup = superseded.get(s.id);
      const by = sup ? root(s.id) : null;
      update.run(
        a.key,
        a.familySource,
        a.familyPath,
        by && by !== s.id ? by : null,
        by && by !== s.id ? sup!.basis : null,
        keyFor(s, a),
        s.id,
      );
    }
  })();
}
