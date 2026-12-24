const $ = (selector) => document.querySelector(selector);
const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const AGENTS = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
};
const CUSTOMIZATION = {
  custom: "Custom",
  modified: "Modified",
  upstream: "Upstream copy",
  unverified: "Upstream · unverified",
  provider: "Provider",
  unknown: "Provenance unknown",
};
const VIEWS = ["overview", "library", "usage", "profiles", "configs", "history"];
const UNDOABLE = ["applied", "applying", "undoing", "recovery_required"];

let state,
  view = "overview",
  agent = "claude",
  place = "global",
  setup = null,
  installs = new Map(),
  upstream = new Map(),
  copies = new Map(),
  editing = null,
  detailId = null,
  plan = null,
  groupEditing = null,
  configs = null,
  configPlace = "global",
  configDoc = null,
  contextCost = null,
  usage = null,
  linked = null,
  toastTimer;

const skill = (id) => state.skills.find((s) => s.id === id);
const tilde = (path) =>
  state?.home && path?.startsWith(state.home + "/")
    ? "~" + path.slice(state.home.length)
    : path;
const placeName = (scope) =>
  !scope || scope === "global" ? "Global" : scope.split("/").pop() || scope;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const date = (iso) => (iso ? new Date(iso).toLocaleString() : "unknown");
const places = () => [
  "global",
  ...state.projects
    .map((p) => p.path)
    .sort((a, b) => placeName(a).localeCompare(placeName(b))),
];
const placeOptions = (selected) =>
  places()
    .map(
      (p) =>
        `<option value="${esc(p)}" ${p === selected ? "selected" : ""}>${esc(p === "global" ? "Global (every project)" : `Project · ${placeName(p)} — ${tilde(p)}`)}</option>`,
    )
    .join("");
const targetLabel = (a, p) => `${AGENTS[a]} · ${placeName(p)}`;
const profilePlace = (p) => (p.scope === "global" ? "global" : p.project_path);

async function api(path, data) {
  let response;
  try {
    response = await fetch(
      path,
      data === undefined
        ? {}
        : {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Skill-Catalog": "1",
            },
            body: JSON.stringify(data),
          },
    );
  } catch {
    throw new Error(
      "Could not reach the local server. Check that Skill cabinet is running, then try again.",
    );
  }
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error("The local server returned an unreadable response. Try again.");
  }
  if (!response.ok) throw new Error(result.error || "Request failed. Try again.");
  return result;
}
function toast(message, error = false) {
  $("#status").textContent = message;
  $("#status").className = `show${error ? " error" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("#status").className = ""), error ? 12000 : 5000);
}
function clearFormError(form) {
  const message = form.querySelector(".form-error");
  if (!message) return;
  message.hidden = true;
  message.textContent = "";
}
function showFormError(form, error) {
  const message = form.querySelector(".form-error");
  message.textContent = error.message;
  message.hidden = false;
  message.tabIndex = -1;
  message.focus();
}
// Runs an action with busy state; form errors stay in the form, others toast.
function guard(fn) {
  return async (...args) => {
    const event = args[0];
    const form =
      event?.currentTarget instanceof HTMLFormElement ? event.currentTarget : null;
    const button =
      form?.querySelector('button[type="submit"]') ||
      (event?.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null);
    const label = button?.textContent;
    if (form) {
      event.preventDefault();
      if (form.getAttribute("aria-busy") === "true") return;
      clearFormError(form);
      form.setAttribute("aria-busy", "true");
    }
    if (button?.disabled) return;
    if (button) {
      button.disabled = true;
      if (button.dataset.busyLabel) button.textContent = button.dataset.busyLabel;
    }
    try {
      await fn(...args);
    } catch (error) {
      if (form) showFormError(form, error);
      else toast(error.message, true);
    } finally {
      if (form) form.setAttribute("aria-busy", "false");
      if (button?.isConnected) {
        button.disabled = false;
        if (button.dataset.busyLabel) button.textContent = label;
      }
    }
  };
}

// ---- Loading and routing ----

async function fetchCatalog() {
  state = await api("/api/catalog");
  usage = null; // Which skills are on may have changed.
  // The server enables the Later import page with --later.
  document.getElementById("later-tab").hidden = !state.later;
  installs = new Map();
  for (const e of state.exposures)
    installs.set(e.skill_id, [...(installs.get(e.skill_id) || []), e]);
  upstream = new Map(state.upstream.map((u) => [u.skill_id, u]));
  copies = new Map();
  for (const s of state.skills)
    if (s.available && s.superseded_by)
      copies.set(s.superseded_by, [...(copies.get(s.superseded_by) || []), s]);
  $("#scan-time").textContent = `Scanned ${date(state.scanned_at)}`;
  try {
    contextCost = indexContextCost(await api("/api/context-cost"));
  } catch (error) {
    contextCost = { error: error.message };
  }
}
async function load() {
  await fetchCatalog();
  await renderView();
}
function route() {
  const [next, query] = location.hash.slice(1).split("?");
  view = VIEWS.includes(next) ? next : "overview";
  // #library?skill=<id> opens that skill's details; #library?q=<text> searches.
  const params = new URLSearchParams(view === "library" ? query : "");
  if (params.has("q")) $("#search").value = params.get("q");
  linked = params.get("skill");
  for (const v of VIEWS) $(`#view-${v}`).hidden = v !== view;
  for (const a of document.querySelectorAll(".tabs a"))
    if (a.getAttribute("href") === `#${view}`) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  if (state)
    renderView()
      .then(openLinked)
      .catch((error) => toast(error.message, true));
}
function openLinked() {
  const id = linked;
  linked = null;
  if (!id) return;
  if (!skill(id))
    return toast("The linked skill is not in this catalog. Rescan, then follow the link again.", true);
  return showDetail(id).catch((error) => toast(error.message, true));
}
async function renderView() {
  if (view === "overview") await refreshSetup();
  else if (view === "library") renderLibrary();
  else if (view === "usage") await renderUsage();
  else if (view === "profiles") renderProfiles();
  else if (view === "configs") await loadConfigs();
  else renderHistory();
}

// ---- Shared row rendering ----

function familyInstalls(s) {
  return [s, ...(copies.get(s.id) || [])].flatMap((c) => installs.get(c.id) || []);
}
function agentBadges(rows) {
  return Object.entries(AGENTS)
    .map(([a, label]) => {
      const mine = rows.filter((e) => e.agent === a);
      if (!mine.length) return "";
      const projects = new Set(mine.filter((e) => e.scope !== "global").map((e) => e.scope)).size;
      const global = mine.some((e) => e.scope === "global");
      const off = mine.every((e) => e.state === "off");
      const where = projects ? ` · ${global ? "global + " : ""}${plural(projects, "project")}` : "";
      return `<span class="origin-badge agent-badge${off ? " off" : ""}">${esc(label + where + (off ? " · off" : ""))}</span>`;
    })
    .join("");
}
function versionText(s) {
  return s.version
    ? "v" + s.version
    : s.package_version
      ? "package " + s.package_version
      : s.revision
        ? "rev " + s.revision.slice(0, 8)
        : "";
}
function statusBadges(s) {
  const out = [];
  if (["custom", "modified", "unknown"].includes(s.customization))
    out.push(
      `<span class="origin-badge custom-${esc(s.customization)}" title="${esc(s.customization_basis)}">${esc(CUSTOMIZATION[s.customization])}</span>`,
    );
  if (upstream.get(s.id)?.state === "update")
    out.push('<span class="origin-badge update-badge">Update available</span>');
  if (s.superseded_by)
    out.push(`<span class="origin-badge older-badge" title="${esc(s.superseded_basis)}">Older copy</span>`);
  const n = (copies.get(s.id) || []).length;
  if (n)
    out.push(`<span class="origin-badge copies-badge" title="Older or identical copies folded into this row">+${n} ${n === 1 ? "copy" : "copies"}</span>`);
  return out.join("");
}
function skillRow(s, { meta = "", badges = "", check = null, context = "" } = {}) {
  const box =
    check === null
      ? ""
      : `<label class="skill-check"><input type="checkbox" data-select="${esc(s.id)}" aria-label="Include ${esc(s.name)}" ${check ? "checked" : ""}></label>`;
  return `<li class="${check ? "chosen" : ""}">${box}<button class="skill-open" data-detail="${esc(s.id)}"><span class="skill-name">${esc(s.name)}</span><span class="skill-meta">${meta}</span>${context ? `<span class="skill-context">${context}</span>` : ""}<span class="skill-description">${esc(s.description)}</span><span class="badges">${badges}</span></button></li>`;
}

// ---- Context cost ----
// `make cabinet-context-cost` writes the context stack's per-skill catalog
// cost to data/context-cost.json. Rows carry the cabinet id they matched by
// SKILL.md path; rows without one match a Library skill by name.

const COST_AGENTS = { codex: "Codex", claude: "Claude" };
function indexContextCost(file) {
  if (!Array.isArray(file?.skills)) return null;
  const byId = new Map(),
    byName = new Map();
  for (const r of file.skills) {
    const s = r.cabinetId && skill(r.cabinetId);
    const [map, key] = s ? [byId, s.superseded_by || s.id] : [byName, r.name];
    const entry = map.get(key) || {};
    if (!entry[r.agent] || (r.listed && !entry[r.agent].listed)) entry[r.agent] = r;
    map.set(key, entry);
  }
  return { ...file, byId, byName };
}
function costFor(s) {
  const byId = contextCost.byId.get(s.superseded_by || s.id) || {},
    byName = contextCost.byName.get(s.name) || {};
  return { codex: byId.codex || byName.codex, claude: byId.claude || byName.claude };
}
// Estimates carry ≈ (chars ÷ 4); a /context measurement is shown as reported.
function costView(a, r) {
  const label = COST_AGENTS[a],
    dir = tilde(contextCost.cwd);
  if (!contextCost.sessions?.[a])
    return { text: `${label} · no session`, cls: "unlisted", why: `No recorded ${AGENTS[a]} session for ${dir}, so there is nothing to measure.` };
  if (!r?.listed)
    return { text: `${label} · not listed`, cls: "unlisted", why: r ? r.basis : `Not among the skills the context stack found for ${dir}.` };
  const why = r.basis + (r.cabinetId ? "" : ` Matched by name: ${AGENTS[a]} loads ${tilde(r.path)}.`);
  return r.measured
    ? { text: `${label} ${r.measured.text}`, cls: "measured", why }
    : { text: `${label} ≈${Number(r.tokens ?? 0).toLocaleString()}`, cls: "", why };
}
const costChip = (v) =>
  `<span class="origin-badge context-chip ${v.cls}" title="${esc(v.why)}">${esc(v.text)}</span>`;
function contextChips(s) {
  if (!contextCost?.skills) return "";
  const costs = costFor(s);
  return Object.keys(COST_AGENTS)
    .map((a) => costChip(costView(a, costs[a])))
    .join("");
}
function contextNote() {
  const refresh = "Refresh with <code>make cabinet-context-cost</code>";
  if (contextCost?.error) return esc(contextCost.error);
  if (!contextCost)
    return `${refresh} to see what each skill's catalog line costs in the Codex and Claude Code first request.`;
  return `Context: catalog-line tokens in each agent's first request for <code>${esc(tilde(contextCost.cwd))}</code>, generated ${esc(date(contextCost.generatedAt))}. ≈ marks estimates (characters ÷ 4); numbers without ≈ were measured by Claude's <code>/context</code>. ${refresh}.`;
}
function contextSection(s) {
  if (!contextCost?.skills) return `<p class="muted">${contextNote()}</p>`;
  const costs = costFor(s);
  return `<dl>${Object.keys(COST_AGENTS)
    .map((a) => {
      const r = costs[a],
        v = costView(a, r);
      // A measured chip hides the estimate; show it beside, never added to it.
      const estimate =
        r?.listed && r.measured && r.tokens != null
          ? ` measured by /context · ≈${r.tokens.toLocaleString()} estimated`
          : "";
      return `<dt>${AGENTS[a]}</dt><dd>${costChip(v)}${esc(estimate)}<br><span class="muted">${esc(v.why)}</span></dd>`;
    })
    .join("")}</dl><p class="muted">${contextNote()}</p>`;
}
function bindRows(root) {
  for (const button of root.querySelectorAll("[data-detail]"))
    button.onclick = guard(() => showDetail(button.dataset.detail));
  for (const box of root.querySelectorAll("[data-select]"))
    box.onchange = () => {
      toggleSelected(box.dataset.select, box.checked);
      renderLibrary();
    };
}

// ---- Installed now ----

function targetProfiles(a = agent, p = place) {
  return state.profiles.filter((x) => x.agent === a && profilePlace(x) === p);
}
function runTarget(run) {
  const reset = run.profile_id.match(/^reset:(\w+):(?:global|project:(.+))$/);
  if (reset) return { kind: "reset", agent: reset[1], place: reset[2] || "global" };
  if (run.profile_id.startsWith("edit:")) return { kind: "edit", agent: run.agent };
  const p = state.profiles.find((x) => x.id === run.profile_id);
  return {
    kind: "profile",
    agent: run.agent,
    place: p ? profilePlace(p) : run.scope === "global" ? "global" : null,
  };
}
function lastRun(a, p) {
  return state.activations.find((run) => {
    const t = runTarget(run);
    return t.kind !== "edit" && t.agent === a && t.place === p;
  });
}
async function refreshSetup() {
  if (place !== "global" && !places().includes(place)) place = "global";
  const query = new URLSearchParams({ agent });
  if (place !== "global") query.set("project", place);
  setup = await api("/api/setup?" + query);
  renderOverview();
}
function renderOverview() {
  for (const b of document.querySelectorAll("[data-agent]"))
    b.setAttribute("aria-pressed", String(b.dataset.agent === agent));
  $("#setup-place").innerHTML = placeOptions(place);
  const rows = setup.skills
    .map((e) => ({ ...e, s: skill(e.skill_id) }))
    .filter((r) => r.s)
    .sort((a, b) => a.s.name.localeCompare(b.s.name));
  const local = rows.filter((r) => !r.managed);
  const on = local.filter((r) => r.state !== "off");
  const off = local.filter((r) => r.state === "off");
  const managed = rows.filter((r) => !!r.managed);
  const updates = on.filter((r) => upstream.get(r.s.id)?.state === "update");
  $("#setup-summary").innerHTML = [
    ["on", on.length, "local skills on", "#setup-on"],
    ["", off.length, "turned off", "#setup-off"],
    ["", managed.length, "from plugins and providers", "#setup-managed"],
    ["", updates.length, "with updates available", "#setup-on"],
  ]
    .map(
      ([cls, n, label, target]) =>
        `<button class="stat ${cls}" data-jump="${target}"><strong>${n}</strong><span>${label}</span></button>`,
    )
    .join("");
  for (const b of document.querySelectorAll("[data-jump]"))
    b.onclick = () => {
      const target = $(b.dataset.jump);
      if (target?.tagName === "DETAILS") target.open = true;
      target?.scrollIntoView({ block: "start", behavior: "smooth" });
    };
  const profiles = targetProfiles();
  $("#apply-profile").innerHTML = profiles.length
    ? profiles.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("")
    : '<option value="">No profiles for this agent and place</option>';
  $("#apply-profile").disabled = $("#apply-selected").disabled = !profiles.length;
  $("#snapshot").disabled = $("#reset").disabled = !on.length;

  const run = lastRun(agent, place);
  const notices = [];
  if (run)
    notices.push(
      `<div class="callout"><span>Last change here: <strong>${esc(run.profile_name)}</strong> · ${esc(run.status.replaceAll("_", " "))} · ${esc(date(run.created_at))}</span>${UNDOABLE.includes(run.status) ? `<button data-undo="${esc(run.id)}">Undo</button>` : ""}</div>`,
    );
  if (!on.length && profiles.length)
    notices.push(
      `<div class="callout"><span>No local skills are on for ${esc(targetLabel(agent, place))}. Turn a saved profile back on:</span><span class="toolbar">${profiles
        .slice(0, 4)
        .map((p) => `<button data-preview="${esc(p.id)}">${esc(p.name)}</button>`)
        .join("")}</span></div>`,
    );
  if (agent === "antigravity" && setup.antigravity_manifest) {
    const m = setup.antigravity_manifest;
    if (m.auto_discovered_count > 0 || m.suggested_folder) {
      const detail =
        m.auto_discovered_count > 0
          ? `${plural(m.auto_discovered_count, "skill")} come from auto-discovered folders that Antigravity cannot disable via settings. Register a library folder in ${tilde(m.file)} to toggle skills with exclude.`
          : `Register ${tilde(m.suggested_folder)} in ${tilde(m.file)} to toggle skills on and off without creating symlinks.`;
      notices.push(
        `<div class="callout"><span>${esc(detail)}</span><button id="open-manifest-dialog">Register folder in skills.json…</button></div>`,
      );
    }
  }
  if (state.warnings.length)
    notices.push(
      `<div class="callout warn"><span>The last scan reported ${plural(state.warnings.length, "warning")}; details are in the browser console.</span></div>`,
    );
  $("#setup-notice").innerHTML = notices.join("");
  bindRunButtons($("#setup-notice"));
  if ($("#open-manifest-dialog"))
    $("#open-manifest-dialog").onclick = () => {
      const m = setup.antigravity_manifest;
      const form = $("#manifest-form");
      clearFormError(form);
      form.reset();
      $("#manifest-dialog-note").textContent =
        `Adds an entries item to ${tilde(m.file)} for ${targetLabel(agent, place)}.`;
      form.elements.folder.value = m.suggested_folder ? tilde(m.suggested_folder) : "";
      $("#manifest-dialog").showModal();
    };

  const row = (r) =>
    skillRow(r.s, {
      meta: esc(
        [r.scopes.some((x) => x !== "global") ? "Project" : "Global", r.s.origin].join(" · "),
      ),
      badges:
        (!["on", "off"].includes(r.state)
          ? `<span class="origin-badge state-on" title="Claude listing mode">${esc(r.state)}</span>`
          : "") + statusBadges(r.s),
    });
  const list = (items, empty) =>
    items.length ? `<ul class="skill-list">${items.map(row).join("")}</ul>` : `<p class="empty">${empty}</p>`;
  $("#setup-lists").innerHTML = `
    <section class="setup-group" id="setup-on"><h3>On · ${on.length}</h3>${list(on, "No local skills are on here.")}</section>
    <details class="setup-group" id="setup-off"><summary><h3>Turned off · ${off.length}</h3></summary>${list(off, "Nothing is turned off.")}</details>
    <details class="setup-group" id="setup-managed"><summary><h3>From plugins and providers · ${managed.length}</h3></summary><p class="muted">Plugins, synced, and bundled skills. Their provider controls them (Claude Code's /plugin, Codex's plugin settings, or Antigravity's config.json), so profiles and resets leave them alone.</p>${list(managed, "None.")}</details>`;
  bindRows($("#setup-lists"));
}
function bindRunButtons(root) {
  for (const b of root.querySelectorAll("[data-undo]"))
    b.onclick = guard(() => undoRun(b.dataset.undo));
  for (const b of root.querySelectorAll("[data-preview]"))
    b.onclick = guard(() => previewTarget(b.dataset.preview));
}
for (const b of document.querySelectorAll("[data-agent]"))
  b.onclick = guard(async () => {
    agent = b.dataset.agent;
    await refreshSetup();
  });
$("#setup-place").onchange = guard(async (event) => {
  place = event.target.value;
  await refreshSetup();
});
$("#apply-selected").onclick = guard(() => previewTarget($("#apply-profile").value));
$("#snapshot").onclick = () => {
  const count = setup.skills.filter((e) => !e.managed && e.state !== "off").length;
  nameDialog({
    title: "Save as profile",
    note: `Saves the ${plural(count, "local skill")} that are on for ${targetLabel(agent, place)}. Apply the profile later to turn exactly these back on.`,
    initial: `${targetLabel(agent, place)} · ${new Date().toLocaleDateString()}`,
    submit: "Save profile",
    action: async (name) => {
      const result = await snapshot(name);
      toast(`Saved “${name}” with ${plural(result.count, "skill")}.`);
    },
  });
};
function snapshot(name) {
  return api("/api/snapshot", {
    name,
    agent,
    project: place === "global" ? null : place,
  }).then(async (result) => {
    await load();
    return result;
  });
}
$("#reset").onclick = () => {
  const count = setup.skills.filter((e) => !e.managed && e.state !== "off").length;
  const form = $("#reset-form");
  clearFormError(form);
  $("#reset-summary").textContent = `Turns off the ${plural(count, "local skill")} that ${count === 1 ? "is" : "are"} on for ${targetLabel(agent, place)}. You review the exact settings change before anything is written.`;
  form.elements.save.checked = true;
  form.elements.name.value = `Before reset · ${targetLabel(agent, place)} · ${new Date().toLocaleDateString()}`;
  $("#reset-name-field").hidden = false;
  $("#reset-dialog").showModal();
};
$("#reset-form").elements.save.onchange = (event) =>
  ($("#reset-name-field").hidden = !event.target.checked);
$("#reset-form").onsubmit = guard(async (event) => {
  const form = event.target;
  if (form.elements.save.checked) {
    const name = form.elements.name.value.trim();
    if (!name) throw new Error("Name the profile, or untick saving it first.");
    await snapshot(name);
  }
  $("#reset-dialog").close();
  await previewTarget(setup.target);
});
$("#manifest-form").onsubmit = guard(async (event) => {
  const data = Object.fromEntries(new FormData(event.target));
  const result = await api("/api/antigravity/manifest-folder", {
    folder: data.folder,
    project: place === "global" ? null : place,
    exclude_all: Boolean(data.exclude_all),
  });
  $("#manifest-dialog").close();
  configs = null;
  await load();
  const overlap = result.overlapping_auto_paths?.length
    ? ` ${plural(result.overlapping_auto_paths.length, "auto-discovered link")} still keep overlapping skills on until moved or removed.`
    : "";
  toast(
    `Registered ${result.entry_path} (${plural(result.skills_found, "skill")}) in ${tilde(result.manifest_file)}.${overlap} Undo is in History.`,
  );
});

// ---- Library ----

function libraryRows() {
  const query = $("#search").value.toLowerCase().trim(),
    show = $("#lib-show").value,
    where = $("#lib-place").value,
    group = $("#lib-group").value,
    older = $("#show-older").checked;
  const members = new Set(
    state.group_skills.filter((m) => m.group_id === group).map((m) => m.skill_id),
  );
  return state.skills.filter((s) => {
    if (!s.available || (!older && s.superseded_by)) return false;
    const rows = familyInstalls(s);
    if (group && !members.has(s.id)) return false;
    if (where && !rows.some((e) => e.scope === where)) return false;
    if (
      query &&
      ![s.name, s.description, s.author, s.source].join(" ").toLowerCase().includes(query)
    )
      return false;
    switch (show) {
      case "claude":
      case "codex":
      case "antigravity":
        return rows.some((e) => e.agent === show);
      case "none":
        return !rows.length;
      case "local":
        return !s.external;
      case "provider":
        return !!s.external;
      case "update":
        return upstream.get(s.id)?.state === "update";
      case "customized":
        return ["custom", "modified"].includes(s.customization);
      case "all":
        return true;
      default:
        // Cached plugin files that no agent has installed stay out of the way.
        return !s.external || rows.length > 0;
    }
  });
}
function renderLibrary() {
  const groupValue = $("#lib-group").value,
    placeValue = $("#lib-place").value;
  $("#lib-group").innerHTML =
    '<option value="">Any group</option>' +
    state.groups
      .map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`)
      .join("");
  $("#lib-group").value = state.groups.some((g) => g.id === groupValue) ? groupValue : "";
  const scopes = [...new Set(state.exposures.map((e) => e.scope))];
  $("#lib-place").innerHTML =
    '<option value="">Anywhere</option>' +
    places()
      .filter((p) => scopes.includes(p))
      .map((p) => `<option value="${esc(p)}">${esc(p === "global" ? "Global" : "Project · " + placeName(p))}</option>`)
      .join("");
  $("#lib-place").value = scopes.includes(placeValue) ? placeValue : "";
  $("#edit-group").hidden = !$("#lib-group").value;

  const p = editing && state.profiles.find((x) => x.id === editing.id);
  if (editing && !p) editing = null;
  $("#edit-bar").hidden = $("#batch").hidden = !editing;
  if (editing) {
    $("#edit-name").textContent = p.name;
    $("#edit-target").textContent = targetLabel(p.agent, profilePlace(p));
    $("#edit-count").textContent = `${plural(editing.selected.size, "skill")} selected${editing.dirty ? " · unsaved" : ""}`;
    $("#edit-save").disabled = !editing.dirty;
  }
  const rows = libraryRows();
  $("#result-count").textContent = plural(rows.length, "skill");
  $("#context-cost-note").innerHTML = contextNote();
  $("#library-list").innerHTML =
    rows
      .map((s) => {
        const picked = editing ? selectedCopy(s) : null;
        const note =
          picked && picked !== s.id
            ? `<span class="origin-badge older-badge">Profile uses ${esc(tilde(skill(picked)?.path.replace(/\/SKILL\.md$/, "")))}</span>`
            : "";
        return skillRow(s, {
          meta: esc([s.author || "Unknown author", versionText(s)].filter(Boolean).join(" · ")),
          badges:
            `<span class="origin-badge">${esc(s.origin)}</span>` +
            statusBadges(s) +
            agentBadges(familyInstalls(s)) +
            note,
          check: editing && !s.external ? !!picked : null,
          context: contextChips(s),
        });
      })
      .join("") ||
    '<li class="empty"><p>No skills match these filters.</p></li>';
  bindRows($("#library-list"));
}
// The profile's selected copy for this row's skill name, if any.
function selectedCopy(s) {
  if (editing.selected.has(s.id)) return s.id;
  return [...editing.selected].find((id) => skill(id)?.name === s.name) ?? null;
}
// A profile holds one copy per skill name; choosing a copy replaces the others.
function toggleSelected(id, on) {
  const s = skill(id);
  for (const other of [...editing.selected])
    if (skill(other)?.name === s.name) editing.selected.delete(other);
  if (on) editing.selected.add(id);
  editing.dirty = true;
}
for (const id of ["search"]) $("#" + id).addEventListener("input", renderLibrary);
for (const id of ["lib-show", "lib-place", "lib-group", "show-older"])
  $("#" + id).addEventListener("change", renderLibrary);
$("#select-visible").onclick = () => {
  for (const s of libraryRows()) if (!s.external) toggleSelected(s.id, true);
  renderLibrary();
};
$("#clear-visible").onclick = () => {
  for (const s of libraryRows()) if (!s.external) toggleSelected(s.id, false);
  renderLibrary();
};
function enterEdit(id) {
  editing = {
    id,
    selected: new Set(
      state.profile_skills.filter((m) => m.profile_id === id).map((m) => m.skill_id),
    ),
    dirty: false,
  };
  $("#lib-show").value = "local";
  if (location.hash !== "#library") location.hash = "#library";
  else renderLibrary();
}
async function saveEdit() {
  const p = state.profiles.find((x) => x.id === editing.id);
  await api("/api/profile", { ...p, skill_ids: [...editing.selected] });
  editing.dirty = false;
  await fetchCatalog();
  renderLibrary();
  toast("Profile saved. Agent settings are unchanged until you apply it.");
}
$("#edit-save").onclick = guard(saveEdit);
$("#edit-preview").onclick = guard(async () => {
  if (editing.dirty) await saveEdit();
  await previewTarget(editing.id);
});
$("#edit-done").onclick = () => {
  if (editing?.dirty && !confirm("Discard unsaved changes to this profile?")) return;
  editing = null;
  location.hash = "#profiles";
};

// ---- Unused skills ----

async function renderUsage() {
  const days = $("#usage-days").value;
  if (usage?.days !== Number(days)) {
    $("#usage-list").innerHTML = '<p class="empty">Reading session history…</p>';
    const report = await api("/api/usage?days=" + days);
    if ($("#usage-days").value !== days) return;
    usage = report;
  }
  const row = (s) =>
    `<li><button class="skill-open" data-detail="${esc(s.id)}"><span class="skill-name">${esc(s.name)}</span><span class="skill-meta">${esc(s.scopes.map(placeName).join(", "))}</span><span class="skill-description">${esc(s.reason)}</span><span class="badges">${s.managed ? '<span class="origin-badge">Provider-managed</span>' : ""}</span></button></li>`;
  const list = (items) => `<ul class="skill-list">${items.map(row).join("")}</ul>`;
  $("#usage-list").innerHTML =
    usage.agents
      .map((section) => {
        const of = (status) => section.skills.filter((s) => s.status === status);
        const group = (status, title) =>
          of(status).length
            ? `<details class="setup-group"><summary><h3>${title} · ${of(status).length}</h3></summary>${list(of(status))}</details>`
            : "";
        const history = section.tracked
          ? `${plural(section.sessions, "session")} in the last ${usage.days} days · history goes back ${plural(section.covered_days ?? 0, "day")}${section.unreadable ? ` · ${section.unreadable} unreadable file(s) or folder(s)` : ""}`
          : "Skill cabinet does not read this agent's session history.";
        const unused = of("unused");
        return `<section class="setup-group"><h3>${esc(section.label)} · ${unused.length} not used</h3><p class="muted">${esc(history)}</p>${unused.length ? list(unused) : ""}${group("unknown", "Cannot tell yet")}${group("new", "Recently added or switched on")}${group("used", "Used")}</section>`;
      })
      .join("") || '<p class="empty">No installed skills were found.</p>';
  bindRows($("#usage-list"));
}
$("#usage-days").onchange = guard(renderUsage);

// ---- Trigger tests ----

const diffLines = (diff) =>
  diff
    .split("\n")
    .map((line) => {
      const kind = /^\+(?!\+\+ )/.test(line) ? "add" : /^-(?!-- )/.test(line) ? "del" : "";
      return kind ? `<span class="diff-${kind}">${esc(line)}</span>` : esc(line);
    })
    .join("\n");

async function loadTriggers(id) {
  const { skill: report } = await api("/api/triggers?id=" + encodeURIComponent(id));
  const box = $("#trigger-results");
  if (detailId !== id || !box) return;
  if (!report) {
    box.innerHTML = '<p class="muted">No tests yet.</p>';
    return;
  }
  const s = report.suggestion;
  box.innerHTML = `<p><strong>${report.passed} of ${report.total} pass</strong></p><ul class="trigger-cases">${report.cases
    .map(
      (c, i) =>
        `<li><span class="pill${c.passed ? "" : " fail"}">${c.passed ? "Pass" : "Fail"}</span> <span class="muted">${c.expect === "trigger" ? "Should trigger" : "Should not trigger"}</span><p class="trigger-prompt">${esc(c.prompt)}</p><p>${esc(c.reason)}${c.ahead.length ? ` Scores below ${esc(c.ahead.slice(0, 3).join(", "))}.` : ""}</p><button type="button" class="relation-remove" data-case="${i}" aria-label="Remove test: ${esc(c.prompt)}">Remove</button></li>`,
    )
    .join("")}</ul>${report.notes.map((n) => `<p class="plan-message warning">${esc(n)}</p>`).join("")}${
    s
      ? `<h4>Suggested description edit</h4><p>With this edit ${s.passed} of ${s.total} pass. This is a preview; SKILL.md is not changed.</p><pre class="diff">${s.diff ? diffLines(s.diff) : esc(s.description)}</pre><button type="button" id="copy-suggestion">${s.diff ? "Copy diff" : "Copy description"}</button>`
      : ""
  }`;
  for (const b of box.querySelectorAll("[data-case]"))
    b.onclick = guard(async () => {
      await api("/api/triggers/case", { id, prompt: report.cases[Number(b.dataset.case)].prompt, remove: true });
      await loadTriggers(id);
    });
  if (s)
    $("#copy-suggestion").onclick = guard(async () => {
      await navigator.clipboard.writeText(s.diff || s.description);
      toast("Copied. Nothing was changed on disk.");
    });
}

// ---- Skill details ----

async function showDetail(id) {
  detailId = id;
  if (!$("#detail").open) $("#detail").showModal();
  $("#detail-content").innerHTML = '<p class="muted">Loading skill details…</p>';
  const s = await api("/api/skill?id=" + encodeURIComponent(id));
  if (detailId !== id) return;
  const exposures = state.exposures.filter((e) => e.skill_id === id);
  const groups = state.groups.filter((g) =>
    state.group_skills.some((m) => m.group_id === g.id && m.skill_id === id),
  );
  const relations = state.relationships.filter((r) => r.from_id === id || r.to_id === id);
  const family = state.skills.filter(
    (o) => o.available && o.family && o.family === skill(id)?.family,
  );
  const u = upstream.get(id);
  const inProfile = editing && !s.external && editing.selected.has(id);
  $("#detail-kind").textContent = s.external ? "Provider-managed skill" : "Skill";
  $("#detail-content").innerHTML = `
    <h2 id="detail-title" class="detail-title" tabindex="-1">${esc(s.name)}</h2>
    <p class="detail-desc">${esc(s.description)}</p>
    <div class="badges">${statusBadges(skill(id))}</div>
    ${editing && !s.external ? `<div class="toolbar" style="margin:12px 0"><button id="detail-toggle" class="${inProfile ? "" : "primary"}">${inProfile ? "Remove from" : "Add to"} ${esc(state.profiles.find((p) => p.id === editing.id)?.name)}</button></div>` : ""}
    ${s.superseded_by ? `<p class="plan-message warning">${esc(s.superseded_basis)} The library shows the newer copy instead.</p>` : ""}
    <section class="detail-section"><h3>Installed for</h3>${Object.entries(AGENTS)
      .map(([a, label]) => {
        const mine = exposures.filter((e) => e.agent === a);
        return `<p><strong>${label}</strong>${mine.length ? mine.map((e) => `<br><span class="pill">${esc(placeName(e.scope))} · ${esc(e.state)}</span> <code>${esc(tilde(e.path))}</code>`).join("") : " · not installed"}</p>`;
      })
      .join("")}</section>
    <section class="detail-section"><h3>In context</h3>${contextSection(skill(id) || s)}</section>
    <section class="detail-section"><h3>Trigger tests</h3><p>Prompts that should or should not start this skill, checked by word overlap with its description. An estimate: no model is called.</p><div id="trigger-results"><p>Loading…</p></div><form class="relation-form" id="trigger-form"><label>Prompt<textarea name="prompt" rows="2" required maxlength="2000"></textarea></label><label>Expectation<select name="expect"><option value="trigger">Should trigger</option><option value="ignore">Should not trigger</option></select></label><p class="form-error" role="alert" hidden></p><button type="submit">Add test</button></form></section>
    ${
      family.length > 1
        ? `<section class="detail-section"><h3>Copies on this Mac · ${family.length}</h3>${family
            .map(
              (c) =>
                `<button class="copy-row" data-related="${esc(c.id)}" ${c.id === id ? 'aria-current="true"' : ""}>${esc(tilde(c.path.replace(/\/SKILL\.md$/, "")))}<span>${esc([c.origin, CUSTOMIZATION[c.customization], versionText(c), upstream.get(c.id)?.state === "update" ? "update available" : upstream.get(c.id)?.state === "current" ? "up to date" : ""].filter(Boolean).join(" · "))}</span><span>${esc(c.superseded_by ? "Folded: " + c.superseded_basis : "Shown in the library")}</span></button>`,
            )
            .join("")}</section>`
        : ""
    }
    <section class="detail-section"><h3>Version and updates</h3><dl>
      <dt>Installed</dt><dd>${esc([s.version && "v" + s.version, s.package_version && "package " + s.package_version, s.revision && "revision " + s.revision.slice(0, 12)].filter(Boolean).join(" · ") || "No version or revision recorded")}</dd>
      <dt>Local changes</dt><dd><span class="origin-badge custom-${esc(s.customization)}">${esc(CUSTOMIZATION[s.customization] || s.customization)}</span><br><span class="muted">${esc(s.customization_basis)}</span></dd>
      <dt>Latest upstream</dt><dd>${u ? `<strong>${esc({ current: "Up to date", update: "Update available", unknown: "Unknown", error: "Check failed" }[u.state])}</strong>${u.latest_version ? " · v" + esc(u.latest_version) : ""}${u.latest_date ? " · " + esc(new Date(u.latest_date).toLocaleDateString()) : ""}<br><span class="muted">${esc(u.basis)} Checked ${esc(date(u.checked_at))}.</span>` : esc(s.external ? "The provider manages updates." : s.customization === "custom" ? "Custom skill; there is no upstream to check." : "Not checked yet. Use Check for updates.")}</dd>
      ${u?.latest_release ? `<dt>Latest repository release</dt><dd>${esc(u.latest_release)} <span class="muted">· may include changes outside this skill</span></dd>` : ""}
    </dl></section>
    <section class="detail-section"><h3>Provenance</h3><dl>
      <dt>Author / owner</dt><dd>${esc(s.author || "Unknown")} <span class="muted">· ${esc(s.author_basis)}</span></dd>
      <dt>Source</dt><dd>${s.source_url ? `<a href="${esc(s.source_url)}" target="_blank" rel="noreferrer">${esc(s.source)}</a>` : esc(s.origin)}</dd>
      <dt>Last local update</dt><dd>${esc(s.updated_at ? date(s.updated_at) : "Unknown")} <span class="muted">· ${esc(s.updated_basis)}</span></dd>
      <dt>Path</dt><dd><code>${esc(tilde(s.path))}</code></dd>
    </dl></section>
    <section class="detail-section"><h3>Groups</h3>${groups.map((g) => `<span class="pill">${esc(g.name)}</span>`).join("") || "<p>Not in a group.</p>"}</section>
    <section class="detail-section"><h3>Connected skills</h3>${
      relations
        .map((r, i) => {
          const other = skill(r.from_id === id ? r.to_id : r.from_id);
          return `<button class="related" data-related="${esc(other.id)}">${esc(other.name)}<span>${esc(r.kind)} · ${r.from_id === id ? "outgoing" : "incoming"}</span><span>${esc(r.evidence)}</span></button>${r.kind !== "mentions" ? `<button class="relation-remove" data-remove="${i}">Remove</button>` : ""}`;
        })
        .join("") || "<p>No connections found.</p>"
    }<details><summary>Add a connection</summary><form class="relation-form" id="relation-form"><label>Related skill<select name="to_id">${state.skills
      .filter((o) => o.available && !o.superseded_by && o.id !== id && !o.external)
      .map((o) => `<option value="${esc(o.id)}">${esc(o.name)} · ${esc(o.source || o.origin)}</option>`)
      .join("")}</select></label><label>Type<select name="kind"><option value="complements">Complements</option><option value="alternative">Alternative</option><option value="requires">Requires</option></select></label><label>Reason<input name="evidence" required placeholder="Why they belong together"></label><p id="relation-form-error" class="form-error" role="alert" hidden></p><button type="submit">Add connection</button></form></details></section>
    <section class="detail-section"><details><summary>Read SKILL.md</summary><pre>${esc(s.body)}</pre></details><details><summary>Frontmatter</summary><pre>${esc(JSON.stringify(JSON.parse(s.frontmatter), null, 2))}</pre></details></section>`;
  for (const b of $("#detail-content").querySelectorAll("[data-related]"))
    b.onclick = guard(() => showDetail(b.dataset.related));
  for (const b of $("#detail-content").querySelectorAll("[data-remove]"))
    b.onclick = guard(async () => {
      await api("/api/relationship", { ...relations[Number(b.dataset.remove)], remove: true });
      await fetchCatalog();
      await showDetail(id);
      toast("Connection removed.");
    });
  $("#relation-form").onsubmit = guard(async (event) => {
    await api("/api/relationship", {
      from_id: id,
      ...Object.fromEntries(new FormData(event.target)),
    });
    await fetchCatalog();
    await showDetail(id);
    toast("Connection saved.");
  });
  $("#trigger-form").onsubmit = guard(async (event) => {
    const form = event.target;
    await api("/api/triggers/case", { id, ...Object.fromEntries(new FormData(form)) });
    form.elements.prompt.value = "";
    await loadTriggers(id);
  });
  loadTriggers(id).catch((error) => toast(error.message, true));
  if ($("#detail-toggle"))
    $("#detail-toggle").onclick = async () => {
      toggleSelected(id, !inProfile);
      renderLibrary();
      await showDetail(id);
    };
  $("#detail-title").focus({ preventScroll: true });
}
$("#detail").addEventListener("close", () => {
  // Closing a linked skill keeps the tab but drops the link, so reload does not reopen it.
  if (location.hash.includes("?")) history.replaceState(null, "", "#" + view);
  const row = document.querySelector(`.view:not([hidden]) [data-detail="${CSS.escape(detailId || "")}"]`);
  detailId = null;
  row?.focus({ preventScroll: true });
});

// ---- Profiles ----

function renderProfiles() {
  const groups = new Map();
  for (const p of state.profiles) {
    const key = `${p.agent}|${profilePlace(p)}`;
    groups.set(key, [...(groups.get(key) || []), p]);
  }
  const order = [...groups.keys()].sort((a, b) => {
    const [aa, ap] = a.split("|"),
      [ba, bp] = b.split("|");
    return (ap === "global" ? 0 : 1) - (bp === "global" ? 0 : 1) || placeName(ap).localeCompare(placeName(bp)) || aa.localeCompare(ba);
  });
  $("#profile-list").innerHTML =
    order
      .map((key) => {
        const [a, p] = key.split("|");
        const run = lastRun(a, p);
        return `<h3 class="target-heading">${esc(targetLabel(a, p))}${p !== "global" ? ` <span class="muted">· ${esc(tilde(p))}</span>` : ""}</h3><div class="profile-cards">${groups
          .get(key)
          .sort((x, y) => x.name.localeCompare(y.name))
          .map((pr) => {
            const count = state.profile_skills.filter((m) => m.profile_id === pr.id).length;
            const active = run?.profile_id === pr.id && run.status === "applied";
            return `<article class="profile-card${active ? " active" : ""}"><h4>${esc(pr.name)}</h4><p class="muted">${plural(count, "skill")} · saved ${esc(new Date(pr.updated_at).toLocaleDateString())}${active ? ` · <strong>applied ${esc(new Date(run.created_at).toLocaleDateString())}</strong>` : ""}</p><div class="toolbar"><button class="primary" data-preview="${esc(pr.id)}">Preview and apply</button><button data-edit="${esc(pr.id)}">Choose skills</button><button data-rename="${esc(pr.id)}">Rename</button><button class="danger" data-delete="${esc(pr.id)}">Delete</button></div></article>`;
          })
          .join("")}</div>`;
      })
      .join("") ||
    '<p class="empty">No profiles yet. Save what is installed now from the Installed tab, or create one.</p>';
  bindRunButtons($("#profile-list"));
  for (const b of $("#profile-list").querySelectorAll("[data-edit]"))
    b.onclick = () => enterEdit(b.dataset.edit);
  for (const b of $("#profile-list").querySelectorAll("[data-rename]"))
    b.onclick = () => {
      const p = state.profiles.find((x) => x.id === b.dataset.rename);
      nameDialog({
        title: "Rename profile",
        initial: p.name,
        submit: "Rename",
        action: async (name) => {
          await api("/api/profile", {
            ...p,
            name,
            skill_ids: state.profile_skills.filter((m) => m.profile_id === p.id).map((m) => m.skill_id),
          });
          await load();
        },
      });
    };
  for (const b of $("#profile-list").querySelectorAll("[data-delete]"))
    b.onclick = guard(async () => {
      const p = state.profiles.find((x) => x.id === b.dataset.delete);
      if (!confirm(`Delete the profile “${p.name}”? Agent settings and History are unchanged.`)) return;
      await api("/api/profile/delete", { id: p.id });
      if (editing?.id === p.id) editing = null;
      await load();
      toast("Profile deleted.");
    });
}
$("#new-profile").onclick = () => {
  const form = $("#profile-form");
  clearFormError(form);
  form.reset();
  form.elements.agent.value = agent;
  form.elements.place.innerHTML = placeOptions(place) + '<option value="other">Another project folder…</option>';
  form.elements.place.value = place;
  $("#project-field").hidden = true;
  $("#profile-dialog").showModal();
};
$("#profile-form").elements.place.onchange = (event) => {
  const other = event.target.value === "other";
  $("#project-field").hidden = !other;
  $("#profile-form").elements.project_path.required = other;
  $("#profile-form").elements.from_current.disabled = other;
};
$("#profile-form").onsubmit = guard(async (event) => {
  const form = event.target,
    data = Object.fromEntries(new FormData(form));
  const where = data.place === "other" ? data.project_path : data.place;
  const result =
    data.from_current && data.place !== "other"
      ? await api("/api/snapshot", {
          name: data.name,
          agent: data.agent,
          project: where === "global" ? null : where,
        })
      : await api("/api/profile", {
          name: data.name,
          agent: data.agent,
          scope: where === "global" ? "global" : "project",
          project_path: where === "global" ? null : where,
          skill_ids: [],
        });
  $("#profile-dialog").close();
  await fetchCatalog();
  enterEdit(result.id);
  toast("Profile created. Tick the skills it should turn on, then save.");
});
function nameDialog({ title, note = "", initial = "", submit, action }) {
  const form = $("#name-form");
  clearFormError(form);
  $("#name-dialog-title").textContent = title;
  $("#name-dialog-note").textContent = note;
  $("#name-dialog-note").hidden = !note;
  $("#name-submit").textContent = submit;
  form.elements.name.value = initial;
  form.onsubmit = guard(async () => {
    await action(form.elements.name.value.trim());
    $("#name-dialog").close();
  });
  $("#name-dialog").showModal();
  form.elements.name.select();
}

// ---- Preview and apply ----

async function previewTarget(id) {
  if (!id) return;
  plan = await api("/api/plan?profile=" + encodeURIComponent(id));
  const offCount = plan.settings.filter((s) => s.enabled === false || s.state === "off").length;
  const onCount = plan.settings.length - offCount;
  $("#apply-error").hidden = $("#apply-result").hidden = true;
  $("#apply-plan").textContent = plan.profile.reset ? "Turn all off" : "Apply profile";
  $("#apply-plan").disabled = !!plan.blockers.length || !plan.change_count;
  $("#plan-title").textContent = plan.profile.name;
  const planSummary =
    plan.profile.agent === "antigravity"
      ? plan.profile.reset
        ? `Excludes ${plural(offCount, "skills.json skill")} for ${esc(targetLabel(plan.profile.agent, profilePlace(plan.profile)))}.`
        : `Adds ${plural(plan.links.length, "skill link")} and updates ${plural(plan.settings.length, "skills.json entry")} for ${esc(targetLabel(plan.profile.agent, profilePlace(plan.profile)))}.`
      : plan.profile.reset
        ? `Sets all ${plural(offCount, "local skill")} for ${esc(targetLabel(plan.profile.agent, profilePlace(plan.profile)))} to off.`
        : `Turns on ${plural(onCount, "skill")} and turns off ${plural(offCount, "other local skill")} for ${esc(targetLabel(plan.profile.agent, profilePlace(plan.profile)))}.`;
  $("#plan-content").innerHTML = `<div class="plan-message">${plan.blockers.length ? "Blocked · resolve the items below" : plan.change_count ? `${plural(plan.change_count, "file change")} ready` : "Already matches the files on disk"} · ${plural(plan.links.length, "new link")}</div>
    <p class="muted">${planSummary} Backups stay in this cabinet for Undo.</p>
    ${plan.blockers.map((b) => `<p class="plan-message blocker">${esc(b)}</p>`).join("")}
    ${plan.warnings.map((w) => `<p class="plan-message warning">${esc(w)}</p>`).join("")}
    ${plan.links.length ? `<h3>New skill links</h3><div class="plan-links">${plan.links.map((l) => `<div><code>${esc(tilde(l.target))}</code><span>↳ ${esc(tilde(l.source))}</span></div>`).join("")}</div>` : ""}
    <h3>Settings change</h3><p class="muted"><code>${esc(tilde(plan.settings_file))}</code></p><pre>${esc(plan.fragment || (plan.profile.agent === "antigravity" ? "No skills.json changes." : "No settings changes."))}</pre>
    <details><summary>Notes</summary><ul>${plan.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul></details>`;
  if (!$("#plan-dialog").open) $("#plan-dialog").showModal();
}
$("#plan-dialog").addEventListener("cancel", (event) => {
  if ($("#plan-dialog").getAttribute("aria-busy") === "true") event.preventDefault();
});
$("#apply-plan").onclick = async () => {
  if (!plan?.review_id || $("#apply-plan").disabled) return;
  const dialog = $("#plan-dialog"),
    button = $("#apply-plan");
  dialog.setAttribute("aria-busy", "true");
  for (const control of dialog.querySelectorAll("button")) control.disabled = true;
  button.textContent = "Applying…";
  let applied = false;
  try {
    const result = await api("/api/apply", { review_id: plan.review_id });
    applied = true;
    button.textContent = result.status === "applied" ? "Applied" : "Already matches";
    $("#apply-result").textContent =
      result.status === "applied"
        ? `Done. ${plan.profile.agent === "codex" ? "Restart Codex" : plan.profile.agent === "antigravity" ? "Run /skills reload or start a new Antigravity session" : "Start a new Claude Code session"} to load the change. Undo is on the Installed tab and in History.`
        : result.message;
    $("#apply-result").hidden = false;
    await load();
  } catch (error) {
    $("#apply-error").textContent = applied
      ? `Applied, but the cabinet could not refresh. Reload the page. ${error.message}`
      : `${error.message} Close this preview and preview again to retry.`;
    $("#apply-error").hidden = false;
    $("#apply-error").focus();
    button.textContent = applied ? "Applied" : "Preview again to retry";
  } finally {
    plan.review_id = null;
    dialog.setAttribute("aria-busy", "false");
    for (const control of dialog.querySelectorAll("button")) control.disabled = false;
    button.disabled = true;
    if (applied && $("#apply-error").hidden) $("#apply-result").focus();
  }
};
$("#download-plan").onclick = () => {
  const a = document.createElement("a"),
    url = URL.createObjectURL(new Blob([JSON.stringify(plan, null, 2)], { type: "application/json" }));
  a.href = url;
  a.download = "skill-profile-plan.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

// ---- Instructions and config files ----

async function loadConfigs(force = false) {
  if (!configs || force) configs = await api("/api/configs");
  const mode = configs.claude_instruction_mode;
  $("#instruction-mode").textContent = `Claude project instructions: ${mode}`;
  if (!configs.locations.some((l) => l.id === configPlace)) configPlace = "global";
  $("#config-place").innerHTML = configs.locations
    .map((l) => {
      const n = l.files.filter((f) => f.exists).length;
      return `<option value="${esc(l.id)}" ${l.id === configPlace ? "selected" : ""}>${esc(l.id === "global" ? "Global" : `${l.label} — ${tilde(l.path)}`)} (${plural(n, "file")})</option>`;
    })
    .join("");
  const location = configs.locations.find((l) => l.id === configPlace);
  const budget = location.antigravity_rules_budget;
  const budgetEl = $("#config-budget");
  if (budget?.files?.length) {
    const note =
      budget.status === "over"
        ? "Over Antigravity's 20,000-token rules budget; over-budget rules demote to path pointers."
        : budget.status === "near"
          ? "Approaching Antigravity's 20,000-token always-on rules budget."
          : "Estimated always-on Antigravity rules (chars ÷ 4, after 24 KB per-file cap).";
    budgetEl.className = `rules-budget ${budget.status}`;
    budgetEl.hidden = false;
    budgetEl.innerHTML = `<div class="budget-head"><strong>Antigravity rules budget</strong><span>≈${budget.tokens.toLocaleString()} / ${budget.budget.toLocaleString()} (${budget.percent}%)</span></div>
      <progress class="budget-bar" value="${Math.min(budget.tokens, budget.budget)}" max="${budget.budget}"></progress>
      <small class="muted">${esc(note)}</small>
      <details><summary>${plural(budget.files.length, "always-on rule")}</summary><ul>${budget.files
        .map(
          (r) =>
            `<li><code>${esc(tilde(r.path))}</code> <span>≈${r.tokens.toLocaleString()}${r.truncated ? " · 24 KB cap" : ""}${location.id !== "global" && r.scope === "global" ? " · global" : ""}</span></li>`,
        )
        .join("")}</ul></details>`;
  } else {
    budgetEl.hidden = true;
    budgetEl.innerHTML = "";
  }
  const item = (f) =>
    `<button class="config-item${f.exists ? "" : " missing"}" data-config="${esc(f.path)}" ${configDoc?.path === f.path ? 'aria-current="true"' : ""}><strong>${esc(f.name)}</strong><small>${esc(f.role)} · ${esc(tilde(f.path))}</small>${f.readonly ? '<span class="reader">read-only</span>' : ""}${f.readers.map((r) => `<span class="reader ${r.status}" title="${esc(r.note)}">${esc(AGENTS[r.agent])} · ${r.status === "read" ? "reads" : r.status === "imported" ? "imports" : "ignores"}</span>`).join("")}</button>`;
  const existing = location.files.filter((f) => f.exists),
    missing = location.files.filter((f) => !f.exists);
  $("#config-list").innerHTML =
    (existing.map(item).join("") || '<p class="muted">No instruction or config files here yet.</p>') +
    (missing.length
      ? `<details><summary>Create a file (${missing.length})</summary>${missing.map(item).join("")}</details>`
      : "");
  for (const b of $("#config-list").querySelectorAll("[data-config]"))
    b.onclick = guard(() => openConfig(b.dataset.config));
}
$("#config-place").onchange = guard(async (event) => {
  configPlace = event.target.value;
  await loadConfigs();
});
const configDirty = () =>
  configDoc && !configDoc.readonly && $("#config-text") && $("#config-text").value !== configDoc.content;
async function openConfig(path, force = false) {
  if (!force && configDirty() && !confirm("Discard unsaved edits to this file?")) return;
  configDoc = await api("/api/config?path=" + encodeURIComponent(path));
  const f = configDoc;
  const known = new Set(configs.locations.flatMap((l) => l.files.map((x) => x.path)));
  $("#config-editor").innerHTML = `
    <div class="section-label">${esc(f.role)}</div>
    <h3>${esc(tilde(f.path))}</h3>
    <ul>${f.readers.map((r) => `<li><span class="reader ${r.status}">${esc(AGENTS[r.agent])} · ${r.status === "read" ? "reads" : r.status === "imported" ? "imports" : "ignores"}</span> ${esc(r.note)}</li>`).join("")}
      ${f.readonly ? "<li>Read-only in Skill cabinet: env variables, headers, and token-like values are redacted before leaving the server. Edit this file directly in your editor.</li>" : ""}
      ${f.tracked ? `<li>Saved in the library repository at <code>${esc(f.tracked)}</code>${f.link ? " (through a link)" : ""}. Commit to keep the change.</li>` : f.link ? `<li>A link to <code>${esc(tilde(f.real))}</code>; saving writes there.</li>` : ""}
      ${f.exists ? `<li>${(f.size / 1024).toFixed(1)} KiB · modified ${esc(date(f.modified))}</li>` : f.readonly ? "<li>This file does not exist yet.</li>" : "<li>This file does not exist yet. Saving creates it.</li>"}
      ${f.imports.map((i) => `<li>Imports <code>@${esc(i.raw)}</code> ${i.exists ? (known.has(i.path) ? `<button class="link-button" data-config="${esc(i.path)}">open</button>` : "") : '<span class="muted">· file not found</span>'}</li>`).join("")}
    </ul>
    <label class="sr-only" for="config-text">Contents of ${esc(f.name)}</label>
    <textarea id="config-text" spellcheck="false" ${f.readonly ? "readonly" : ""}>${esc(f.content)}</textarea>
    <p id="config-error" class="form-error" role="alert" hidden></p>
    ${f.readonly ? '<div class="toolbar"><span class="muted">Read-only · secrets redacted</span></div>' : `<div class="toolbar"><button id="config-save" class="primary" disabled>${f.exists ? "Save" : "Create file"}</button><button id="config-revert" disabled>Revert</button><span class="muted">${f.format === "markdown" ? "Markdown" : f.format.toUpperCase() + " is checked before saving"} · ⌘S saves</span></div>`}`;
  for (const b of $("#config-editor").querySelectorAll("[data-config]"))
    b.onclick = guard(async () => {
      const target = configs.locations.find((l) => l.files.some((x) => x.path === b.dataset.config));
      if (target) configPlace = target.id;
      await openConfig(b.dataset.config);
      await loadConfigs();
    });
  if (!f.readonly) {
    const text = $("#config-text");
    text.oninput = () => {
      $("#config-save").disabled = $("#config-revert").disabled = !configDirty() && f.exists;
      $("#config-error").hidden = true;
    };
    text.onkeydown = (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === "s") {
        event.preventDefault();
        $("#config-save").click();
      }
    };
    $("#config-save").disabled = f.exists;
    $("#config-revert").onclick = () => {
      text.value = f.content;
      text.oninput();
    };
    $("#config-save").onclick = guard(async () => {
      try {
        await api("/api/config", { path: f.path, content: text.value, base_hash: f.hash });
      } catch (error) {
        $("#config-error").textContent = error.message;
        $("#config-error").hidden = false;
        return;
      }
      await fetchCatalog();
      await loadConfigs(true);
      await openConfig(f.path, true);
      toast(`Saved ${f.name}. Undo is in History. Start a new agent session to load it.`);
    });
  }
  await loadConfigs();
}

// ---- History ----

function renderHistory() {
  const kind = { reset: "Turn all off", edit: "File edit", profile: "Profile apply" };
  $("#history-list").innerHTML =
    state.activations
      .map((run) => {
        const t = runTarget(run);
        return `<div class="activation-run"><div><strong>${esc(run.profile_name)}</strong><span>${esc(kind[t.kind])} · ${esc(t.kind === "edit" ? AGENTS[run.agent] || "Shared" : targetLabel(run.agent, t.place || run.scope))} · ${esc(run.status.replaceAll("_", " "))} · ${esc(date(run.created_at))}</span><code>${esc(tilde(run.settings_file))}</code>${run.error ? `<span class="muted">${esc(run.error)}</span>` : ""}</div>${UNDOABLE.includes(run.status) ? `<button data-undo="${esc(run.id)}">Undo</button>` : ""}</div>`;
      })
      .join("") || '<p class="empty">Nothing has been applied or edited from this cabinet yet.</p>';
  bindRunButtons($("#history-list"));
}
async function undoRun(id) {
  $("#undo-error").hidden = true;
  try {
    await api("/api/undo", { id });
  } catch (error) {
    $("#undo-error").textContent = error.message;
    $("#undo-error").hidden = false;
    if (view !== "history") toast(error.message, true);
    return;
  }
  configs = null;
  await load();
  toast("Undone. Restart or start a new agent session to load the restored files.");
}

// ---- Groups, locations, scan, updates ----

function openGroup(id = null) {
  clearFormError($("#group-form"));
  groupEditing = id;
  const g = state.groups.find((x) => x.id === id);
  const members = new Set(
    id
      ? state.group_skills.filter((m) => m.group_id === id).map((m) => m.skill_id)
      : editing
        ? editing.selected
        : [],
  );
  $("#group-dialog-title").textContent = id ? "Edit group" : "New group";
  $("#group-form").elements.name.value = g?.name || "";
  $("#group-form").elements.description.value = g?.description || "";
  $("#group-members").innerHTML = state.skills
    .filter((s) => s.available && !s.external && (!s.superseded_by || members.has(s.id)))
    .map((s) => `<label><input type="checkbox" value="${esc(s.id)}" ${members.has(s.id) ? "checked" : ""}>${esc(s.name)} <span class="muted">· ${esc(s.origin)}</span></label>`)
    .join("");
  $("#group-dialog").showModal();
}
$("#new-group").onclick = () => openGroup();
$("#edit-group").onclick = () => openGroup($("#lib-group").value);
$("#group-form").onsubmit = guard(async (event) => {
  const data = Object.fromEntries(new FormData(event.target));
  const result = await api("/api/group", {
    ...data,
    ...(groupEditing ? { id: groupEditing } : {}),
    skill_ids: [...$("#group-members").querySelectorAll("input:checked")].map((i) => i.value),
  });
  await fetchCatalog();
  renderLibrary();
  $("#lib-group").value = result.id;
  renderLibrary();
  $("#group-dialog").close();
  toast("Group saved.");
});
$("#edit-locations").onclick = () => {
  clearFormError($("#locations-form"));
  $("#locations-form").elements.roots.value = state.project_roots.map(tilde).join("\n");
  $("#locations-found").innerHTML =
    state.projects
      .map((p) => `<li><code>${esc(tilde(p.path))}</code> <span class="muted">${esc(p.sources.join(", "))}</span></li>`)
      .join("") || '<li class="muted">No project skill folders found yet.</li>';
  $("#locations-dialog").showModal();
};
$("#locations-form").onsubmit = guard(async () => {
  const roots = $("#locations-form")
    .elements.roots.value.split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const result = await api("/api/locations", { roots });
  configs = null;
  await load();
  $("#locations-dialog").close();
  toast(`Scanned ${plural(result.skills, "skill")} in ${result.elapsed_seconds}s; ${plural(state.projects.length, "project")} have skills.`);
});
$("#rescan").dataset.busyLabel = "Scanning…";
$("#rescan").onclick = guard(async () => {
  const result = await api("/api/scan", {});
  configs = null;
  await load();
  toast(`Scanned ${result.skills} skills in ${result.elapsed_seconds}s.${result.warnings.length ? ` ${plural(result.warnings.length, "warning")}; see the console.` : ""}`);
  if (result.warnings.length) console.warn(result.warnings);
});
$("#check-updates").dataset.busyLabel = "Checking…";
$("#check-updates").onclick = guard(async () => {
  const result = await api("/api/updates", {});
  await load();
  toast(
    `Checked ${plural(result.checked, "skill")} in ${result.elapsed_seconds}s: ${plural(result.updates, "update")} available${result.errors ? `; ${result.errors} could not be checked (see the console)` : ""}.`,
    result.errors > 0,
  );
  if (result.warnings.length) console.warn(result.warnings);
});

for (const button of document.querySelectorAll("dialog .close"))
  button.onclick = () => button.closest("dialog").close();
for (const form of document.querySelectorAll("form"))
  form.addEventListener("input", () => clearFormError(form));
window.addEventListener("beforeunload", (event) => {
  if (editing?.dirty || configDirty()) {
    event.preventDefault();
    event.returnValue = "";
  }
});
window.addEventListener("hashchange", route);

async function start() {
  route();
  try {
    await load();
    if (state.warnings.length) console.warn(state.warnings);
    await openLinked();
  } catch (error) {
    $(`#view-${view}`).insertAdjacentHTML(
      "afterbegin",
      '<div class="callout warn" id="load-error"><span role="alert">Could not load the cabinet. Check that the local server is running.</span><button id="retry-load">Try again</button></div>',
    );
    $("#retry-load").onclick = () => {
      $("#load-error").remove();
      start();
    };
    toast(error.message, true);
  }
}
start();
