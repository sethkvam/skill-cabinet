const $ = (selector) => document.querySelector(selector);
const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const labels = {
  new: "New",
  reviewing: "Reviewing",
  dismissed: "Dismissed",
  adopted: "Adopted",
};
let state,
  sourceID,
  inspection,
  preview,
  current,
  reviewBaseline = "",
  generation = 0,
  toastTimer;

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
      "Could not reach Skill cabinet. Check the Mac connection and retry.",
    );
  }
  const value = await response.json();
  if (!response.ok)
    throw new Error(value.error || "The request failed. Try again.");
  return value;
}
function toast(message) {
  $("#status").textContent = message;
  $("#status").className = "show";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("#status").className = ""), 6000);
}
function showError(container, error) {
  const message = container.querySelector(".form-error");
  message.textContent = error.message;
  message.hidden = false;
  message.tabIndex = -1;
  message.focus();
}
async function run(form, button, action) {
  if (form.getAttribute("aria-busy") === "true") return;
  form.querySelector(".form-error").hidden = true;
  form.setAttribute("aria-busy", "true");
  const original = button.textContent;
  button.disabled = true;
  button.textContent = "Working…";
  try {
    await action();
  } catch (error) {
    showError(form, error);
  } finally {
    form.setAttribute("aria-busy", "false");
    button.textContent = original;
    button.disabled = false;
    syncConnection();
    countImport();
  }
}
async function load() {
  const request = ++generation;
  $("#candidates").setAttribute("aria-busy", "true");
  const next = await api(
    "/api/consideration" +
      (sourceID ? "?source=" + encodeURIComponent(sourceID) : ""),
  );
  if (request !== generation) return;
  state = next;
  sourceID = next.source?.id;
  $("#page-error").hidden = $("#retry-inbox").hidden = true;
  $("#configure").textContent = state.source
    ? "Connection settings"
    : "Connect Later";
  $(".connection-panel").hidden = $(".inbox-filters").hidden = !state.source;
  $("#source").innerHTML = state.sources
    .map(
      (s) =>
        `<option value="${esc(s.id)}">${esc(s.category_name)} · ${esc(s.account_id)} · ${esc(s.root.split("/").pop())}</option>`,
    )
    .join("");
  $("#source").value = sourceID || "";
  if (state.source) {
    $("#connection-description").textContent =
      `Exact category: ${state.source.category_name}. Each import starts with a preview.`;
    const link = new URL("/library", state.source.base_url);
    link.searchParams.set("view", "category");
    link.searchParams.set("category", state.source.category_id);
    $("#open-later").href = link.href;
  }
  render();
  $("#candidates").setAttribute("aria-busy", "false");
}
async function loadPage() {
  try {
    await load();
  } catch (error) {
    $("#candidates").setAttribute("aria-busy", "false");
    if (!state) $("#candidates").innerHTML = "";
    sourceID = state?.source?.id;
    $("#source").value = sourceID || "";
    showError($("main"), error);
    $("#retry-inbox").hidden = false;
  }
}
function render() {
  const filter = $("#review-filter").value;
  const query = $("#candidate-search").value.trim().toLocaleLowerCase();
  const counts = { considering: 0, dismissed: 0, adopted: 0 };
  for (const item of state.candidates)
    counts[
      ["new", "reviewing"].includes(item.review_state)
        ? "considering"
        : item.review_state
    ]++;
  $("#candidate-count").textContent =
    `${counts.considering} to consider · ${counts.dismissed} dismissed · ${counts.adopted} adopted`;
  $("#inbox-kicker").textContent =
    filter === "adopted" ? "REVIEW HISTORY" : "NOT INSTALLED";
  $("#inbox-title").textContent =
    filter === "adopted"
      ? "Adopted candidates"
      : filter === "dismissed"
        ? "Dismissed candidates"
        : "For consideration";
  const items = state.candidates.filter(
    (item) =>
      (filter === "considering"
        ? ["new", "reviewing"].includes(item.review_state)
        : item.review_state === filter) &&
      (!query ||
        [item.title, item.url, item.notes]
          .join(" ")
          .toLocaleLowerCase()
          .includes(query)),
  );
  $("#candidates").innerHTML =
    items
      .map(
        (item) => `<article class="candidate-card">
    <div class="candidate-meta"><span class="pill">${labels[item.review_state]}</span><span>Saved ${esc(new Date(item.saved_at).toLocaleDateString())}</span></div>
    <h3>${esc(item.title)}</h3><a class="candidate-url" href="${esc(item.url)}" target="_blank" rel="noreferrer">${esc(item.url)}</a>
    ${item.notes ? `<p class="candidate-note">${esc(item.notes)}</p>` : ""}
    ${item.review_state === "adopted" ? `<p class="muted">${item.local_skill ? `Linked local definition: ${esc(item.local_skill.name)}` : "Previously linked definition is no longer in the available collection."}</p>` : ""}
    <div class="candidate-actions"><button type="button" data-review="${esc(item.id)}">Review candidate</button><a href="${esc(item.later_url)}" target="_blank" rel="noreferrer">Open in Later ↗</a></div>
  </article>`,
      )
      .join("") ||
    `<div class="empty"><h3>${!state.source ? "Bring your skill discoveries from Later" : query ? "No matching reviews" : filter === "considering" ? "Room for your next useful skill" : `No ${filter} candidates`}</h3><p>${!state.source ? "Connect a category from your reading library to choose links for this inbox." : query ? "Try another title, URL, or word from your notes." : filter === "considering" ? "Import from your chosen Later category to review links here." : "Your reviews will appear here when you save that status."}</p></div>`;
  for (const button of document.querySelectorAll("[data-review]"))
    button.onclick = () => openReview(button.dataset.review);
}
$("#source").onchange = () => {
  sourceID = $("#source").value;
  loadPage();
};
$("#review-filter").onchange = render;
$("#candidate-search").oninput = render;
$("#retry-inbox").onclick = loadPage;

const connectionForm = $("#connection-form");
$("#configure").onclick = async () => {
  try {
    await load();
  } catch (error) {
    showError($("main"), error);
    return;
  }
  inspection = null;
  const connection = state.source || state.defaults;
  connectionForm.elements.root.value = connection.root;
  connectionForm.elements.base_url.value = connection.base_url;
  $("#connection-settings").open = !state.source;
  $("#category-choice").hidden = true;
  connectionForm.querySelector(".form-error").hidden = true;
  syncConnection();
  $("#connection-dialog").showModal();
};
function syncConnection() {
  $("#save-connection").disabled =
    !inspection || !connectionForm.elements.category_id.value;
}
for (const name of ["root", "base_url"])
  connectionForm.elements[name].oninput = () => {
    inspection = null;
    $("#category-choice").hidden = true;
    syncConnection();
  };
$("#inspect-later").onclick = () =>
  run(connectionForm, $("#inspect-later"), async () => {
    if (!connectionForm.reportValidity()) return;
    const input = {
      root: connectionForm.elements.root.value,
      base_url: connectionForm.elements.base_url.value,
    };
    const result = await api("/api/later/inspect", input);
    if (
      input.root !== connectionForm.elements.root.value ||
      input.base_url !== connectionForm.elements.base_url.value
    )
      throw new Error(
        "Connection settings changed while loading. Find categories again.",
      );
    inspection = result;
    $("#later-account").textContent = `Library account: ${result.account_id}`;
    connectionForm.elements.category_id.innerHTML = result.categories
      .map(
        (category) =>
          `<option value="${esc(category.id)}">${esc(category.name)}</option>`,
      )
      .join("");
    const existing = state.sources.find(
      (source) =>
        source.root === result.root && source.account_id === result.account_id,
    );
    if (
      existing &&
      result.categories.some((c) => c.id === existing.category_id)
    )
      connectionForm.elements.category_id.value = existing.category_id;
    $("#category-choice").hidden = false;
    if (!result.categories.length)
      throw new Error(
        "Create a category in Later, assign your skill links, then find categories again.",
      );
    connectionForm.elements.category_id.focus();
  });
connectionForm.onsubmit = (event) => {
  event.preventDefault();
  run(connectionForm, $("#save-connection"), async () => {
    if (!inspection)
      throw new Error("Find categories before saving this connection.");
    const existing = state.sources.find(
      (source) =>
        source.root === inspection.root &&
        source.account_id === inspection.account_id,
    );
    const result = await api("/api/later/source", {
      root: inspection.root,
      base_url: inspection.base_url,
      account_id: inspection.account_id,
      category_id: connectionForm.elements.category_id.value,
      revision: existing?.revision,
    });
    sourceID = result.id;
    await load();
    $("#connection-dialog").close();
    toast("Later category connected. Preview its links when you are ready.");
  });
};

const importForm = $("#import-form");
function countImport() {
  const count = $("#import-items").querySelectorAll("input:checked").length;
  $("#confirm-import").disabled = !preview || !count;
  $("#confirm-import").textContent =
    `Import selected${count ? ` (${count})` : ""}`;
}
async function makePreview() {
  preview = null;
  $("#import-items").innerHTML =
    '<p class="empty">Loading category links from Later…</p>';
  countImport();
  let result;
  try {
    result = await api("/api/later/preview", { source_id: sourceID });
  } catch (error) {
    $("#import-description").textContent =
      "The category preview is unavailable.";
    $("#import-items").innerHTML =
      '<p class="empty">Check the connection, then refresh this preview. Your saved reviews are still available.</p>';
    throw error;
  }
  preview = result;
  $("#import-description").textContent =
    `${result.source.category_name} · ${result.items.length} links. New links are selected; existing reviews keep their status and notes.`;
  $("#import-items").innerHTML =
    result.items
      .map(
        (item) =>
          `<label class="import-item"><input type="checkbox" value="${esc(item.id)}" ${item.existing_state ? "" : "checked"} /><span>${esc(item.title)}<small>${esc(item.url)}</small><small>${item.existing_state ? `Already imported · ${labels[item.existing_state]}` : "New candidate"}</small></span></label>`,
      )
      .join("") ||
    '<p class="empty">No web links are assigned to this category. Add links in Later, then refresh this preview.</p>';
}
$("#preview-import").onclick = () => {
  importForm.querySelector(".form-error").hidden = true;
  $("#import-description").textContent =
    "Checking the selected Later category…";
  $("#import-dialog").showModal();
  run(importForm, $("#refresh-preview"), makePreview);
};
$("#refresh-preview").onclick = () =>
  run(importForm, $("#refresh-preview"), makePreview);
$("#import-items").onchange = countImport;
for (const [id, checked] of [
  ["select-import", true],
  ["clear-import", false],
])
  $("#" + id).onclick = () => {
    for (const input of $("#import-items").querySelectorAll("input"))
      input.checked = checked;
    countImport();
  };
importForm.onsubmit = (event) => {
  event.preventDefault();
  run(importForm, $("#confirm-import"), async () => {
    if (!preview) throw new Error("Refresh the import preview first.");
    const input = {
      preview_id: preview.preview_id,
      item_ids: [...$("#import-items").querySelectorAll("input:checked")].map(
        (input) => input.value,
      ),
    };
    preview = null;
    const result = await api("/api/later/import", input);
    $("#review-filter").value = "considering";
    $("#candidate-search").value = "";
    await load();
    $("#import-dialog").close();
    toast(
      `${result.added} candidates added; ${result.refreshed} existing reviews refreshed.`,
    );
  });
};

const reviewForm = $("#review-form");
function reviewValues() {
  return {
    review_state: reviewForm.elements.review_state.value,
    notes: reviewForm.elements.notes.value,
    local_skill_id: reviewForm.elements.local_skill_id.value,
    confirm_match: reviewForm.elements.confirm_match.checked,
  };
}
function renderLocalSkills(selected = "") {
  reviewForm.elements.local_skill_id.innerHTML =
    '<option value="">Choose a local definition</option>' +
    state.local_skills
      .map(
        (skill) =>
          `<option value="${esc(skill.id)}">${esc(skill.name)} · ${esc(skill.source_url || skill.path)}</option>`,
      )
      .join("");
  reviewForm.elements.local_skill_id.value = selected;
  showLocalDefinition();
}
function showLocalDefinition() {
  const selected = state.local_skills.find(
    (skill) => skill.id === reviewForm.elements.local_skill_id.value,
  );
  $("#local-definition").textContent = selected
    ? selected.path
    : "Rescan after installing a skill to make it available here.";
}
function openReview(id) {
  current = state.candidates.find((item) => item.id === id);
  $("#review-title").textContent = current.title;
  $("#review-provenance").innerHTML =
    `<p class="muted">From ${esc(current.category_name)} · saved ${esc(new Date(current.saved_at).toLocaleDateString())}</p><a href="${esc(current.url)}" target="_blank" rel="noreferrer">Read source ↗</a><a href="${esc(current.later_url)}" target="_blank" rel="noreferrer">Open in Later ↗</a><p class="muted">A saved link can describe several skills. Review the actual definition before installing.</p>`;
  reviewForm.elements.review_state.value = current.review_state;
  reviewForm.elements.notes.value = current.notes;
  reviewForm.elements.confirm_match.checked =
    current.review_state === "adopted";
  renderLocalSkills(current.local_skill_id || "");
  $("#adoption-fields").hidden = current.review_state !== "adopted";
  reviewForm.querySelector(".form-error").hidden = true;
  reviewBaseline = JSON.stringify(reviewValues());
  if (!$("#review-dialog").open) $("#review-dialog").showModal();
}
reviewForm.elements.review_state.onchange = () => {
  $("#adoption-fields").hidden =
    reviewForm.elements.review_state.value !== "adopted";
};
reviewForm.elements.local_skill_id.onchange = () => {
  reviewForm.elements.confirm_match.checked = false;
  showLocalDefinition();
};
$("#reload-review").onclick = () =>
  run(reviewForm, $("#reload-review"), async () => {
    if (
      JSON.stringify(reviewValues()) !== reviewBaseline &&
      !confirm("Replace your unsaved edits with the saved review?")
    )
      return;
    const id = current.id;
    await load();
    openReview(id);
  });
$("#rescan-local").onclick = () =>
  run(reviewForm, $("#rescan-local"), async () => {
    const selected = reviewForm.elements.local_skill_id.value;
    await api("/api/scan", {});
    await load();
    renderLocalSkills(selected);
    reviewForm.elements.confirm_match.checked = false;
  });
reviewForm.onsubmit = (event) => {
  event.preventDefault();
  run(reviewForm, reviewForm.querySelector('[type="submit"]'), async () => {
    await api("/api/consideration/review", {
      id: current.id,
      revision: current.revision,
      ...reviewValues(),
    });
    await load();
    $("#review-dialog").close();
    toast("Review saved.");
  });
};
for (const dialog of document.querySelectorAll("dialog")) {
  const canClose = () =>
    dialog.querySelector("form").getAttribute("aria-busy") !== "true" &&
    (dialog.id !== "review-dialog" ||
      JSON.stringify(reviewValues()) === reviewBaseline ||
      confirm("Discard unsaved review notes and status changes?"));
  dialog.querySelector(".close").onclick = () => {
    if (canClose()) dialog.close();
  };
  dialog.addEventListener("cancel", (event) => {
    if (!canClose()) event.preventDefault();
  });
}
window.addEventListener("beforeunload", (event) => {
  if (
    $("#review-dialog").open &&
    JSON.stringify(reviewValues()) !== reviewBaseline
  ) {
    event.preventDefault();
    event.returnValue = "";
  }
});
loadPage();
