PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  author TEXT,
  author_basis TEXT NOT NULL,
  source TEXT,
  source_url TEXT,
  version TEXT,
  revision TEXT,
  package_version TEXT,
  updated_at TEXT NOT NULL,
  updated_basis TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  installer_hash TEXT,
  path TEXT NOT NULL UNIQUE,
  origin TEXT NOT NULL,
  external INTEGER NOT NULL CHECK (external IN (0,1)),
  available INTEGER NOT NULL CHECK (available IN (0,1)),
  frontmatter TEXT NOT NULL,
  body TEXT NOT NULL,
  customization TEXT NOT NULL DEFAULT 'unknown',
  customization_basis TEXT NOT NULL DEFAULT '',
  upstream_path TEXT,
  upstream_key TEXT,
  folder_hash TEXT,
  family TEXT,
  family_source TEXT,
  family_path TEXT,
  superseded_by TEXT,
  superseded_basis TEXT
);
CREATE TABLE IF NOT EXISTS exposures (
  skill_id TEXT NOT NULL REFERENCES skills(id),
  agent TEXT NOT NULL CHECK (agent IN ('codex','claude','antigravity')),
  scope TEXT NOT NULL,
  path TEXT NOT NULL,
  state TEXT NOT NULL,
  PRIMARY KEY (agent, path)
);
CREATE TABLE IF NOT EXISTS groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  basis TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS group_skills (
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  skill_id TEXT NOT NULL REFERENCES skills(id),
  PRIMARY KEY (group_id,skill_id)
);
CREATE TABLE IF NOT EXISTS relationships (
  from_id TEXT NOT NULL REFERENCES skills(id),
  to_id TEXT NOT NULL REFERENCES skills(id),
  kind TEXT NOT NULL CHECK (kind IN ('mentions','complements','alternative','requires')),
  evidence TEXT NOT NULL,
  PRIMARY KEY (from_id,to_id,kind)
);
CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  agent TEXT NOT NULL CHECK (agent IN ('codex','claude','antigravity')),
  scope TEXT NOT NULL CHECK (scope IN ('global','project')),
  project_path TEXT,
  updated_at TEXT NOT NULL,
  CHECK ((scope = 'global' AND project_path IS NULL) OR
         (scope = 'project' AND project_path IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS profile_skills (
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  skill_id TEXT NOT NULL REFERENCES skills(id),
  mode TEXT,
  PRIMARY KEY (profile_id,skill_id)
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS activation_runs (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL,
  profile_name TEXT NOT NULL,
  agent TEXT NOT NULL,
  scope TEXT NOT NULL,
  settings_file TEXT NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('applying','applied','undoing','undone','rolled_back','recovery_required')),
  journal TEXT NOT NULL,
  error TEXT
);
CREATE TABLE IF NOT EXISTS later_sources (
  id TEXT PRIMARY KEY,
  root TEXT NOT NULL,
  account_id TEXT NOT NULL,
  base_url TEXT NOT NULL,
  category_id TEXT NOT NULL,
  category_name TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  UNIQUE(root, account_id)
);
CREATE TABLE IF NOT EXISTS skill_candidates (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES later_sources(id),
  account_id TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  occurrence_id TEXT NOT NULL,
  saved_at TEXT NOT NULL,
  reading_state TEXT NOT NULL CHECK(reading_state IN ('unread','read','dismissed')),
  category_id TEXT NOT NULL,
  category_name TEXT NOT NULL,
  review_state TEXT NOT NULL DEFAULT 'new' CHECK(review_state IN ('new','reviewing','dismissed','adopted')),
  notes TEXT NOT NULL DEFAULT '',
  local_skill_id TEXT REFERENCES skills(id),
  verified_hash TEXT,
  first_imported_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  UNIQUE(source_id, account_id, url),
  CHECK((review_state = 'adopted' AND local_skill_id IS NOT NULL AND verified_hash IS NOT NULL)
     OR (review_state <> 'adopted' AND local_skill_id IS NULL AND verified_hash IS NULL))
);
-- Network update-check results. A row applies while its key matches the skill's current key.
CREATE TABLE IF NOT EXISTS upstream_status (
  skill_id TEXT PRIMARY KEY REFERENCES skills(id),
  upstream_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('current','update','unknown','error')),
  latest_revision TEXT,
  latest_date TEXT,
  latest_version TEXT,
  latest_release TEXT,
  basis TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  exact INTEGER NOT NULL DEFAULT 0
);
-- Owner-written trigger test prompts, keyed by skill name so they outlive rescans.
CREATE TABLE IF NOT EXISTS trigger_cases (
  skill_name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  expect TEXT NOT NULL CHECK (expect IN ('trigger','ignore')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (skill_name, prompt)
);
-- When an agent first had a skill switched on, for the unused report. since is
-- milliseconds; 0 means it was on before the catalog began to track this.
CREATE TABLE IF NOT EXISTS skill_on_since (
  agent TEXT NOT NULL,
  skill_name TEXT NOT NULL,
  since INTEGER NOT NULL,
  PRIMARY KEY (agent, skill_name)
);
-- Both tables are additions that older code ignores, so the version stays 6.
PRAGMA user_version = 6;
