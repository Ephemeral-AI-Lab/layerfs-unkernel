const CHUNK = 64 * 1024;
const MAX_DIFF_LINES = 360;
const DOWNLOAD_FOLDER = "layerfs-downloads";
const number = new Intl.NumberFormat();
const date = new Intl.DateTimeFormat(undefined, {dateStyle: "medium", timeStyle: "short"});

const parentPath = path => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
const childPath = (parent, name) => parent ? `${parent}/${name}` : name;
const fieldKey = fields => fields ? JSON.stringify([fields.project, fields.branch, fields.workspace]) : null;
const short = value => value ? String(value).slice(0, 12) : "—";
const errorText = error => error instanceof Error ? error.message : String(error);

function humanSize(bytes) {
  if (bytes < 1024) return `${number.format(bytes)} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let size = bytes / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${size.toLocaleString(undefined, {maximumFractionDigits: 1})} ${units[unit]}`;
}

function content(tag, classes, label) {
  const node = document.createElement(tag);
  if (classes) node.className = classes;
  if (label !== undefined) node.textContent = label;
  return node;
}

function rowButton(label, action) {
  const button = content("button", "files-row-button", label);
  button.type = "button";
  button.addEventListener("click", action);
  return button;
}

function displayDate(value) {
  return Number.isFinite(value) && value > 0 ? date.format(new Date(value)) : "—";
}

function linesBetween(before, after) {
  const left = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const right = after.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  if (left.length > MAX_DIFF_LINES || right.length > MAX_DIFF_LINES) return null;
  const width = right.length + 1;
  const lengths = new Uint16Array((left.length + 1) * width);
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      const index = i * width + j;
      lengths[index] = left[i] === right[j]
        ? lengths[index + width + 1] + 1
        : Math.max(lengths[index + width], lengths[index + 1]);
    }
  }
  const rows = [];
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    if (i < left.length && j < right.length && left[i] === right[j]) {
      rows.push({op: " ", text: left[i++]});
      j++;
    } else if (j < right.length && (i === left.length || lengths[i * width + j + 1] > lengths[(i + 1) * width + j])) {
      rows.push({op: "+", text: right[j++]});
    } else {
      rows.push({op: "-", text: left[i++]});
    }
  }
  return rows;
}

function patch(rows) {
  const result = content("pre", "files-patch");
  for (const {op, text} of rows) {
    const line = content("span", "files-patch-line", op + " " + text.replace(/\n$/, ""));
    if (op === "-" || op === "+") line.dataset.op = op;
    result.append(line, "\n");
  }
  return result;
}

function displayFile(value) {
  if (!value) return "Missing";
  const size = value.kind === "file" ? ` • ${humanSize(value.size)}` : "";
  const mode = Number.isInteger(value.mode) ? ` • ${value.mode.toString(8).padStart(4, "0")}` : "";
  return `${value.kind[0].toUpperCase() + value.kind.slice(1)}${size}${mode}`;
}

async function downloadFolder() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(DOWNLOAD_FOLDER, {create: true});
}

function offerDownload(file, filename, remove) {
  const href = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = href;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  // Chrome reads the disk-backed File asynchronously.
  setTimeout(() => {
    URL.revokeObjectURL(href);
    void remove().catch(() => {});
  }, 120_000);
}

export function mountFiles(container, desktop) {
  const main = content("div", "files-app");
  main.innerHTML = `
    <nav class="files-tabs" role="tablist" aria-label="Files views">
      <button type="button" id="files-folder-tab" role="tab" aria-selected="true" aria-controls="files-folders" data-view="folders">Files</button>
      <button type="button" id="files-changes-tab" role="tab" aria-selected="false" aria-controls="files-changes" data-view="changes" tabindex="-1">Changes</button>
      <button type="button" id="files-transfer-tab" role="tab" aria-selected="false" aria-controls="files-transfers" data-view="transfers" tabindex="-1">Transfers</button>
    </nav>
    <div class="files-identity" data-testid="files-workspace"></div>
    <section class="files-view" id="files-folders" role="tabpanel" aria-labelledby="files-folder-tab">
      <div class="files-controls">
        <button type="button" class="tool" data-testid="files-up">Up</button>
        <button type="button" class="tool" data-testid="files-refresh">Refresh</button>
        <button type="button" class="tool" data-testid="files-upload">Upload…</button>
        <input type="file" data-testid="files-upload-input" hidden>
        <button type="button" class="tool" data-testid="files-download">Download</button>
        <button type="button" class="tool" data-testid="files-open-terminal">Open in Terminal</button>
        <button type="button" class="tool" data-testid="files-open-pi">Open in Pi</button>
      </div>
      <nav class="files-location" aria-label="Workspace location" data-testid="files-location"></nav>
      <div class="files-scroll">
        <table class="files-table">
          <thead><tr><th scope="col">Name</th><th scope="col">Size</th><th scope="col">Modified</th></tr></thead>
          <tbody data-testid="files-rows"></tbody>
        </table>
        <p class="files-tip" data-testid="files-empty" hidden></p>
        <button type="button" class="tool files-more" data-testid="files-more" hidden>Show more</button>
      </div>
    </section>
    <section class="files-view" id="files-changes" role="tabpanel" aria-labelledby="files-changes-tab" hidden>
      <div class="files-controls">
        <button type="button" class="tool" data-testid="files-review-refresh">Refresh</button>
        <button type="button" class="tool" data-testid="files-review-update">Update</button>
        <button type="button" class="tool primary" data-testid="files-review-commit">Commit…</button>
      </div>
      <div class="files-scroll files-review">
        <div class="files-review-state" data-testid="files-review-state"></div>
        <section class="files-conflict" data-testid="files-conflict" hidden aria-label="Workspace conflicts"></section>
        <section class="files-diff" aria-labelledby="files-diff-title">
          <h3 id="files-diff-title">Workspace diff</h3>
          <form class="files-diff-form">
            <label for="files-diff-path">File path</label>
            <input type="text" id="files-diff-path" autocomplete="off" spellcheck="false" required maxlength="4096" placeholder="README.md">
            <button type="submit" class="tool" data-testid="files-diff">Compare</button>
          </form>
          <div class="files-difference" data-testid="files-difference"></div>
        </section>
        <section class="files-history" aria-labelledby="files-history-title">
          <h3 id="files-history-title">Branch history</h3>
          <ul data-testid="files-history"></ul>
          <button type="button" class="tool" data-testid="files-history-next" hidden>Older Commits</button>
          <div class="files-difference files-published" data-testid="files-published"></div>
        </section>
      </div>
    </section>
    <section class="files-view" id="files-transfers" role="tabpanel" aria-labelledby="files-transfer-tab" hidden>
      <div class="files-scroll">
        <p class="files-tip" data-testid="files-transfer-empty">Uploads and downloads will appear here.</p>
        <ol class="files-transfer-list" data-testid="files-transfer-list"></ol>
      </div>
    </section>
    <p class="files-footer" role="status" aria-live="polite" data-testid="files-status"></p>
    <dialog class="classic-dialog window files-commit-dialog" aria-labelledby="files-commit-title">
      <header class="titlebar"><h2 id="files-commit-title">Commit Workspace</h2></header>
      <form>
        <p data-testid="files-commit-target"></p>
        <label for="files-commit-message">Message</label>
        <input type="text" id="files-commit-message" maxlength="250" required>
        <div class="dialog-actions">
          <button type="submit" class="tool primary" data-testid="files-confirm-commit">Commit</button>
          <button type="button" class="tool" data-testid="files-cancel-commit">Cancel</button>
        </div>
      </form>
    </dialog>
  `;
  container.append(main);

  const get = name => main.querySelector(`[data-testid="${name}"]`);
  const tabs = [...main.querySelectorAll("[data-view]")];
  const fileInput = get("files-upload-input");
  const dirRows = get("files-rows");
  const diffPath = main.querySelector("#files-diff-path");
  const diffForm = diffPath.form;
  const dialog = main.querySelector("dialog");
  const commitInput = dialog.querySelector("input");
  let fields = null;
  let folder = "";
  let selected;
  let view = "folders";
  let nextOffset = null;
  let inList = false;
  let inactive = false;
  let changing = false;
  let diffSequence = 0;
  let listSequence = 0;
  let reviewSequence = 0;
  let historySequence = 0;
  let publishedSequence = 0;
  let historyAt;
  let historyAfter;
  let commitFields;
  const jobs = new Map();
  const notices = new Map();

  function call(operation, ...args) { return desktop.client.request(operation, ...args); }

  function showNotice() {
    const {message = "", failed = false} = notices.get(view) ?? {};
    const status = get("files-status");
    status.textContent = message;
    status.title = message;
    status.dataset.error = String(failed);
  }

  function report(message, failed = false, owner = view) {
    if (inactive) return;
    notices.set(owner, {message, failed});
    if (owner === view) showNotice();
  }

  function disableControls() {
    get("files-up").disabled = !fields || !folder;
    get("files-refresh").disabled = !fields || inList;
    get("files-upload").disabled = !fields || inList;
    get("files-download").disabled = !fields || selected?.kind !== "file";
    get("files-more").disabled = inList;
    get("files-open-terminal").disabled = !fields || (selected && !["file", "directory"].includes(selected.kind));
    get("files-open-pi").disabled = get("files-open-terminal").disabled;
    get("files-review-refresh").disabled = !fields || changing;
    get("files-review-update").disabled = !fields || changing;
    get("files-review-commit").disabled = !fields || changing;
    get("files-diff").disabled = !fields;
    diffPath.disabled = !fields;
  }

  function changeView(next) {
    view = next;
    for (const tab of tabs) {
      const selectedTab = tab.dataset.view === view;
      tab.tabIndex = selectedTab ? 0 : -1;
      tab.setAttribute("aria-selected", String(selectedTab));
      main.querySelector("#" + tab.getAttribute("aria-controls")).hidden = !selectedTab;
    }
    showNotice();
    if (view === "changes") void loadReview();
  }

  function breadcrumbs() {
    const location = get("files-location");
    location.replaceChildren();
    const paths = folder ? folder.split("/") : [];
    ["Workspace", ...paths].forEach((name, i) => {
      const path = paths.slice(0, i).join("/");
      if (i > 0) location.append(content("span", "files-breadcrumb-separator", "/"));
      if (path === folder) {
        const current = content("span", "files-current-directory", name);
        current.setAttribute("aria-current", "location");
        location.append(current);
      } else {
        location.append(rowButton(name, () => void loadFolder(path)));
      }
    });
  }

  function select(row, entry) {
    selected = entry;
    for (const node of dirRows.rows) {
      const pressed = node === row;
      node.dataset.selected = String(pressed);
      node.querySelector("button[aria-pressed]")?.setAttribute("aria-pressed", String(pressed));
    }
    if (entry.kind === "file") diffPath.value = childPath(folder, entry.name);
    disableControls();
    report(`${entry.name}${entry.kind === "file" ? " • " + humanSize(entry.size) : ""}`);
  }

  function fileRow(entry) {
    const row = content("tr");
    row.dataset.name = entry.name;
    row.dataset.kind = entry.kind;
    const title = content("td");
    const openDirectory = entry.kind === "directory";
    const button = rowButton("", () => {
      if (openDirectory) void loadFolder(childPath(folder, entry.name));
      else select(row, entry);
    });
    if (!openDirectory) button.setAttribute("aria-pressed", "false");
    button.setAttribute("aria-label", openDirectory ? `Open folder ${entry.name}` : entry.name);
    const icon = content("span", "files-icon");
    icon.dataset.kind = entry.kind;
    icon.setAttribute("aria-hidden", "true");
    const label = content("span", "files-entry-name", entry.name);
    button.append(icon, label);
    title.append(button);
    row.append(title, content("td", "files-size", entry.kind === "file" ? humanSize(entry.size) : "—"),
      content("td", "files-modified", displayDate(entry.modified)));
    return row;
  }

  async function loadFolder(path = folder, append = false) {
    const seq = ++listSequence;
    const active = fields;
    const empty = get("files-empty");
    const page = get("files-more");
    if (!append) {
      folder = path;
      selected = undefined;
      dirRows.replaceChildren();
      nextOffset = null;
      page.hidden = true;
    }
    breadcrumbs();
    if (!active) {
      inList = false;
      empty.textContent = "Open a Workspace in Terminal or Pi to browse its files.";
      empty.hidden = false;
      disableControls();
      return;
    }
    inList = true;
    empty.textContent = "Reading directory…";
    empty.hidden = append;
    report("Reading Workspace files…", false, "folders");
    disableControls();
    try {
      const {items, next} = await call("files-list", active, path, append ? nextOffset : 0);
      if (seq !== listSequence || inactive) return;
      items.sort((a, b) => Number(b.kind === "directory") - Number(a.kind === "directory")
        || a.name.localeCompare(b.name, undefined, {numeric: true}));
      dirRows.append(...items.map(fileRow));
      nextOffset = next;
      page.hidden = nextOffset === null;
      empty.textContent = "This folder is empty.";
      empty.hidden = Boolean(dirRows.rows.length);
      const count = dirRows.rows.length;
      report(`${number.format(count)} ${count === 1 ? "item" : "items"}${nextOffset === null ? "" : " shown"}`, false, "folders");
    } catch (error) {
      if (seq !== listSequence || inactive) return;
      empty.textContent = errorText(error);
      empty.hidden = append;
      report(errorText(error), true, "folders");
    } finally {
      if (seq === listSequence) {
        inList = false;
        disableControls();
      }
    }
  }

  function reviewStatus(status) {
    const panel = get("files-review-state");
    const facts = content("dl", "files-facts");
    const {inodes, entries} = status.overlay ?? {};
    const rows = [["Activity", status.activity ?? "Unavailable"], ["Base", short(status.base ?? status.baseLayer)], [
      "Workspace changes",
      Number.isFinite(inodes) && Number.isFinite(entries)
        ? `${number.format(inodes)} changed inodes • ${number.format(entries)} directory entries`
        : "Unavailable",
    ]];
    for (const [label, value] of rows) facts.append(content("dt", "", label), content("dd", "", value));
    panel.replaceChildren(facts);
    if (status.localFailure) panel.append(content("p", "files-review-error", status.localFailure));
  }

  function showConflict(conflict) {
    const panel = get("files-conflict");
    panel.replaceChildren();
    panel.hidden = !conflict;
    if (!conflict) return;
    panel.append(content("h3", "", "Conflicting changes"));
    panel.append(content("p", "", `Branch head ${short(conflict.head)} • Workspace base ${short(conflict.base)}`));
    const paths = content("ul");
    for (const item of conflict.conflicts ?? []) {
      const path = typeof item === "string" ? item : item.path;
      if (!path) continue;
      const li = content("li");
      li.append(rowButton(path, () => {
        diffPath.value = path.replace(/^\//, "");
        void compare();
      }));
      paths.append(li);
    }
    panel.append(paths);
    if (conflict.markers) panel.append(content("p", "", "LayerFS wrote conflict markers into the Workspace."));
    if (conflict.truncated) panel.append(content("p", "", "LayerFS returned a partial conflict list."));
  }

  async function loadReview() {
    const seq = ++reviewSequence;
    const active = fields;
    const panel = get("files-review-state");
    if (!active) {
      panel.textContent = "Open a Workspace to review local changes.";
      return;
    }
    panel.textContent = "Reading Workspace status…";
    try {
      const {status, conflict} = await call("files-review", active);
      if (seq !== reviewSequence || inactive) return;
      reviewStatus(status);
      showConflict(conflict);
    } catch (error) {
      if (seq === reviewSequence && !inactive) panel.textContent = errorText(error);
    }
    if (seq === reviewSequence) void loadHistory();
  }

  async function compare() {
    if (!fields) return;
    const seq = ++diffSequence;
    const path = diffPath.value.replace(/^\//, "");
    const panel = get("files-difference");
    panel.textContent = "Comparing Workspace and base…";
    try {
      const {base, current, at} = await call("files-diff", fields, path);
      if (seq !== diffSequence || inactive) return;
      panel.replaceChildren(content("p", "files-comparison", `Base ${short(at)} · ${displayFile(base)}  →  Workspace · ${displayFile(current)}`));
      if (!base && !current) {
        panel.append(content("p", "", "This path is absent from the Workspace and its base."));
        return;
      }
      if ((base && typeof base.text !== "string") || (current && typeof current.text !== "string")) {
        panel.append(content("p", "", "Line diff requires a UTF-8 file of 48 KiB or less."));
        return;
      }
      const before = base?.text ?? "";
      const after = current?.text ?? "";
      if (before === after) {
        panel.append(content("p", "", base?.mode === current?.mode ? "No text change." : "Only file metadata changed."));
        return;
      }
      const rows = linesBetween(before, after);
      if (rows) panel.append(patch(rows));
      else panel.append(content("p", "", `Text changed. A line preview is available for files up to ${MAX_DIFF_LINES} lines.`));
    } catch (error) {
      if (seq === diffSequence && !inactive) panel.textContent = errorText(error);
    }
  }

  async function loadHistory(append = false) {
    if (!fields) return;
    const seq = ++historySequence;
    const list = get("files-history");
    const more = get("files-history-next");
    more.disabled = true;
    if (!append) list.replaceChildren(content("li", "files-tip", "Reading Branch history…"));
    try {
      const result = await call("files-history", fields, append ? {at: historyAt, after: historyAfter} : {});
      if (seq !== historySequence || inactive) return;
      if (!append) list.replaceChildren();
      for (const item of result.items ?? []) {
        const li = content("li", "files-history-entry");
        const button = rowButton(item.message || short(item.commit), () => void publishedDiff(item.commit));
        button.title = item.commit;
        li.append(button, content("span", "files-history-date", displayDate(item.createdMs)));
        list.append(li);
      }
      if (!list.childElementCount) list.append(content("li", "files-tip", "No Commits on this Branch."));
      historyAt = result.at ?? historyAt;
      historyAfter = result.next;
      more.hidden = !historyAfter;
    } catch (error) {
      if (seq === historySequence && !inactive) list.replaceChildren(content("li", "files-tip", errorText(error)));
    } finally {
      if (seq === historySequence) more.disabled = false;
    }
  }

  async function publishedDiff(commit) {
    const seq = ++publishedSequence;
    const panel = get("files-published");
    panel.textContent = `Reading Commit ${short(commit)}…`;
    try {
      const result = await call("files-published-diff", fields, commit);
      if (seq !== publishedSequence || inactive) return;
      panel.replaceChildren(content("h4", "", `Commit ${short(result.to ?? commit)}`));
      if (!result.items?.length) panel.append(content("p", "", "No changed paths."));
      for (const item of result.items ?? []) {
        const detail = content("details", "files-published-entry");
        detail.append(content("summary", "", `${item.change} ${item.path}`));
        if (item.hunks?.length) detail.append(patch(item.hunks));
        else detail.append(content("p", "", item.hunksOmitted ? "LayerFS omitted this patch." : "No line changes."));
        panel.append(detail);
      }
      if (result.next) panel.append(content("p", "", "Showing the first 24 changed paths."));
    } catch (error) {
      if (seq === publishedSequence && !inactive) panel.textContent = errorText(error);
    }
  }

  async function mutate(operation, active, message) {
    if (changing || !active) return;
    changing = true;
    disableControls();
    report(operation === "commit" ? "Committing Workspace…" : "Updating Workspace…", false, "changes");
    try {
      const answer = await call(`files-${operation}`, active, message);
      if (fieldKey(active) !== fieldKey(fields) || inactive) return;
      const label = {
        Committed: `Committed ${short(answer.head)}.`,
        Updated: `Updated to ${short(answer.head)}.`,
        UpToDate: "Workspace is up to date.",
      }[answer.kind] ?? answer.kind;
      report(label, false, "changes");
    } catch (error) {
      if (fieldKey(active) === fieldKey(fields) && !inactive) {
        report(errorText(error), true, "changes");
        if (error.code === "Conflict") showConflict(error.detail);
      }
    } finally {
      changing = false;
      disableControls();
      if (view === "changes" && !inactive) void loadReview();
    }
  }

  function syncWorkspace() {
    const active = desktop.getWorkspace();
    if (fieldKey(active) === fieldKey(fields)) return;
    fields = active;
    notices.delete("changes");
    notices.delete("folders");
    showNotice();
    diffSequence++;
    publishedSequence++;
    get("files-difference").replaceChildren();
    get("files-published").replaceChildren();
    get("files-history").replaceChildren();
    showConflict(null);
    diffPath.value = "";
    get("files-workspace").textContent = active ? `${active.project} / ${active.branch} / ${active.workspace}` : "No Workspace selected";
    void loadFolder("");
    if (view === "changes") void loadReview();
  }

  function jobEvent(job) {
    const {id, name, direction, bytes, total, state, message} = job;
    desktop.registerTransfer?.({id, name, direction, bytes, total, state, message});
    if (inactive) return;
    job.meter.hidden = total == null;
    job.meter.max = total || 1;
    job.meter.value = bytes || (state === "complete" && !total ? 1 : 0);
    job.detail.textContent = `${humanSize(bytes)}${total == null ? "" : " / " + humanSize(total)} • ${message}`;
    job.row.dataset.state = state;
    job.cancel.hidden = state !== "running" || job.finalizing;
  }

  function transferNotice(message, failed = false) {
    report(message, failed, "folders");
    report(message, failed, "transfers");
  }

  async function cancelJob(job) {
    if (job.state !== "running" || job.finalizing || job.cancelled) return;
    job.cancelled = true;
    job.message = "Cancelling…";
    job.cancel.disabled = true;
    jobEvent(job);
    try { await call("files-transfer-cancel", job.id); }
    catch (error) { job.message = errorText(error); }
  }

  function transferEntry(direction, filename, total) {
    const id = crypto.randomUUID();
    const job = {id, name: filename, direction, bytes: 0, total, state: "running", message: "Starting…"};
    job.row = content("li", "files-transfer");
    job.row.dataset.name = filename;
    job.row.dataset.direction = direction;
    const header = content("div", "files-transfer-head");
    const title = content("strong", "files-transfer-title", filename);
    title.title = filename;
    job.cancel = rowButton("Cancel", () => void cancelJob(job));
    job.cancel.classList.add("tool");
    header.append(title, job.cancel);
    job.meter = content("progress", "files-meter");
    job.meter.setAttribute("aria-label", direction === "upload" ? "Upload progress" : "Download progress");
    job.detail = content("span", "files-transfer-detail", job.message);
    job.row.append(header, job.meter, job.detail);
    const list = get("files-transfer-list");
    list.prepend(job.row);
    const settled = [...list.children].filter(row => row.dataset.state !== "running" && row !== job.row);
    if (settled.length >= 24) settled.at(-1).remove();
    get("files-transfer-empty").hidden = true;
    jobs.set(id, job);
    jobEvent(job);
    transferNotice(`${direction === "upload" ? "Uploading" : "Downloading"} ${filename}…`);
    return job;
  }

  function ensureActive(job) {
    if (job.cancelled) throw new DOMException("Transfer cancelled", "AbortError");
  }

  function finishJob(job, error) {
    if (error) {
      job.state = job.cancelled ? "cancelled" : "failed";
      job.message = job.cancelled ? "Cancelled" : errorText(error);
    } else {
      job.state = "complete";
      job.message = job.direction === "download" ? "Saved to Chrome downloads" : "Uploaded";
    }
    jobEvent(job);
    jobs.delete(job.id);
    transferNotice(`${job.name} • ${job.message}`, job.state === "failed");
  }

  async function upload(file, active, directory) {
    const job = transferEntry("upload", file.name, file.size);
    try {
      await call("files-upload-open", job.id, active, childPath(directory, file.name), file.size);
      for (let offset = 0; offset < file.size; offset += CHUNK) {
        ensureActive(job);
        const bytes = new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer());
        ensureActive(job);
        await call("files-upload-write", job.id, bytes);
        job.bytes += bytes.length;
        job.message = "Uploading…";
        jobEvent(job);
      }
      ensureActive(job);
      job.finalizing = true;
      job.message = "Finishing…";
      jobEvent(job);
      await call("files-upload-close", job.id);
      if (fieldKey(fields) === fieldKey(active) && folder === directory && !inactive) await loadFolder(directory);
      finishJob(job);
    } catch (error) {
      await call("files-transfer-cancel", job.id).catch(() => {});
      finishJob(job, error);
    }
  }

  async function download(entry, active, directory) {
    const job = transferEntry("download", entry.name, entry.size);
    let writer;
    let stage;
    try {
      const {size} = await call("files-download-open", job.id, active, childPath(directory, entry.name));
      ensureActive(job);
      job.total = size;
      const opfs = await downloadFolder();
      stage = () => opfs.removeEntry(job.id);
      const handle = await opfs.getFileHandle(job.id, {create: true});
      writer = await handle.createWritable();
      for (;;) {
        ensureActive(job);
        const bytes = await call("files-download-read", job.id);
        ensureActive(job);
        if (!bytes) break;
        await writer.write(bytes);
        job.bytes += bytes.length;
        job.message = "Downloading…";
        jobEvent(job);
      }
      job.finalizing = true;
      jobEvent(job);
      await writer.close();
      const file = await handle.getFile();
      offerDownload(file, entry.name, stage);
      finishJob(job);
    } catch (error) {
      await writer?.abort().catch(() => {});
      await stage?.().catch(() => {});
      await call("files-transfer-cancel", job.id).catch(() => {});
      finishJob(job, error);
    }
  }

  async function openIn(action) {
    if (!fields) return;
    const relativePath = selected ? childPath(folder, selected.name) : folder;
    const directory = selected?.kind === "directory" ? relativePath : folder;
    try {
      await desktop[action]({
        project: fields.project, branch: fields.branch, workspace: fields.workspace, directory, relativePath,
        ...(selected?.kind === "file" ? {selectedFile: relativePath} : {}),
      });
    } catch (error) {
      report(errorText(error), true);
    }
  }

  for (const tab of tabs) {
    tab.addEventListener("click", () => changeView(tab.dataset.view));
    tab.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const index = tabs.indexOf(tab);
      const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
        : (index + tabs.length + (event.key === "ArrowRight" ? 1 : -1)) % tabs.length;
      changeView(tabs[next].dataset.view);
      tabs[next].focus();
    });
  }
  get("files-up").onclick = () => void loadFolder(parentPath(folder));
  get("files-refresh").onclick = () => void loadFolder();
  get("files-more").onclick = () => void loadFolder(folder, true);
  get("files-upload").onclick = () => fileInput.click();
  fileInput.onchange = () => {
    const file = fileInput.files[0];
    fileInput.value = "";
    if (file && fields) void upload(file, fields, folder);
  };
  get("files-download").onclick = () => {
    if (selected?.kind === "file" && fields) void download(selected, fields, folder);
  };
  get("files-open-terminal").onclick = () => void openIn("openTerminal");
  get("files-open-pi").onclick = () => void openIn("openPi");
  get("files-review-refresh").onclick = () => void loadReview();
  get("files-review-update").onclick = () => void mutate("update", fields);
  get("files-review-commit").onclick = () => {
    if (!fields) return;
    commitFields = fields;
    get("files-commit-target").textContent = `Publish saved changes from ${fields.workspace} to ${fields.project} / ${fields.branch}.`;
    commitInput.value = "";
    dialog.showModal();
    commitInput.focus();
  };
  get("files-cancel-commit").onclick = () => dialog.close();
  commitInput.form.onsubmit = event => {
    event.preventDefault();
    if (!commitInput.value.trim()) {
      commitInput.setCustomValidity("Enter a Commit message.");
      commitInput.reportValidity();
      return;
    }
    dialog.close();
    void mutate("commit", commitFields, commitInput.value);
  };
  commitInput.oninput = () => commitInput.setCustomValidity("");
  diffForm.onsubmit = event => {
    event.preventDefault();
    void compare();
  };
  get("files-history-next").onclick = () => void loadHistory(true);

  const unsubscribe = desktop.subscribeWorkspace(syncWorkspace);
  fields = undefined;
  syncWorkspace();

  return {
    focus() { tabs.find(tab => tab.dataset.view === view)?.focus(); },
    dispose() {
      inactive = true;
      unsubscribe?.();
      for (const job of jobs.values()) void cancelJob(job);
      main.remove();
    },
  };
}
