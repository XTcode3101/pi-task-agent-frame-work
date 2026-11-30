const byId = (id) => document.getElementById(id);
const stringify = (value) => JSON.stringify(value, null, 2);
const codeTools = new Set(["bash", "write", "edit"]);
const fileLabels = { prompts: "Tên tệp .md", skills: "Tên skill", hooks: "Tên hook (không có .ts)" };
let token = "";
let bundle;
let allowExtensionCode = false;

async function request(path, options = {}, bearer = token) {
  const response = await fetch(`/admin/api${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${bearer}`,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.message ?? `HTTP ${response.status}`);
    error.messages = data.errors;
    throw error;
  }
  return data;
}

function showStatus(message, errors = []) {
  byId("status").textContent = message;
  const list = byId("errors");
  list.replaceChildren(...errors.map((text) => {
    const item = document.createElement("li");
    item.textContent = text;
    return item;
  }));
  list.hidden = errors.length === 0;
}

function parseEditor(id, label, optional = false) {
  const text = byId(id).value.trim();
  if (!text && optional) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} phải là JSON hợp lệ.`);
  }
}

function addFile(group, name = "", text = "", enabled = false) {
  const row = document.createElement("div");
  row.className = "file-row";
  const fileName = document.createElement("input");
  fileName.value = name;
  fileName.placeholder = fileLabels[group];
  fileName.setAttribute("aria-label", fileLabels[group]);
  fileName.required = true;
  const content = document.createElement("textarea");
  content.value = text;
  content.spellcheck = false;
  content.setAttribute("aria-label", "Nội dung tệp");
  const remove = document.createElement("button");
  remove.type = "button";
  remove.textContent = "Xóa";
  remove.addEventListener("click", () => row.remove());
  row.append(fileName, remove, content);
  if (group === "hooks") {
    const label = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = enabled;
    label.append(checkbox, " Bật hook");
    row.append(label);
  }
  byId(group).append(row);
  return fileName;
}

function readFiles(group) {
  const entries = new Map();
  const enabled = [];
  for (const row of byId(group).children) {
    const name = row.querySelector("input").value.trim();
    if (entries.has(name)) throw new Error(`Tên tệp bị trùng trong ${group}.`);
    entries.set(name, row.querySelector("textarea").value);
    if (row.querySelector('input[type="checkbox"]')?.checked) enabled.push(name);
  }
  return { files: Object.fromEntries(entries), enabled };
}

function renderModels(selected = byId("model").value) {
  let providers;
  try {
    providers = Object.entries(parseEditor("models", "models.json", true)?.providers ?? {});
  } catch {
    byId("key-warning").hidden = true;
    return;
  }
  const ids = providers.flatMap(([name, provider]) =>
    Array.isArray(provider?.models)
      ? provider.models.filter((model) => typeof model?.id === "string").map(({ id }) => `${name}/${id}`)
      : [],
  );
  if (selected && !ids.includes(selected)) ids.unshift(selected);
  const select = byId("model");
  select.replaceChildren(new Option("Mặc định", ""), ...ids.map((id) => new Option(id, id)));
  select.value = selected;
  byId("key-warning").hidden = !providers.some(([, provider]) => {
    const key = provider?.apiKey;
    return typeof key === "string" && key !== "***" && !key.startsWith("$") && !key.startsWith("!");
  });
}

function render(data) {
  bundle = data.bundle;
  allowExtensionCode = data.allowExtensionCode;
  const { config } = bundle;
  for (const group of Object.keys(fileLabels)) {
    byId(group).replaceChildren();
    for (const [name, text] of Object.entries(bundle[group])) {
      addFile(group, name, text, config.extensions.includes(name));
    }
  }
  byId("hook-fields").disabled = !allowExtensionCode;
  byId("hooks-locked").hidden = allowExtensionCode;
  byId("tools").replaceChildren(...data.builtinTools.map((name) => {
    const label = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = name;
    checkbox.checked = config.tools.includes(name);
    label.classList.toggle("danger", codeTools.has(name));
    label.append(checkbox, ` ${name}`);
    return label;
  }));
  byId("models").value = bundle.models ? stringify(bundle.models) : "";
  byId("model-file").value = "";
  renderModels(config.model ?? "");
  byId("mcp").value = stringify(config.mcp);
  byId("schema").value = config.outputSchema ? stringify(config.outputSchema) : "";
  byId("logging").checked = config.logging.enabled;
  byId("retention").value = config.logging.retentionDays;
}

function readBundle() {
  const config = {
    ...bundle.config,
    model: byId("model").value || undefined,
    mcp: parseEditor("mcp", "MCP"),
    outputSchema: parseEditor("schema", "Output schema", true),
    tools: Array.from(byId("tools").querySelectorAll("input:checked"), ({ value }) => value),
    logging: { enabled: byId("logging").checked, retentionDays: byId("retention").valueAsNumber },
  };
  const hooks = allowExtensionCode ? readFiles("hooks") : { files: bundle.hooks, enabled: config.extensions };
  config.extensions = hooks.enabled;
  return {
    config,
    models: parseEditor("models", "models.json", true),
    prompts: readFiles("prompts").files,
    skills: readFiles("skills").files,
    hooks: hooks.files,
  };
}

function logPath(name) {
  return "/logs/" + name.split("/").map((part) => encodeURIComponent(part)).join("/");
}

async function openLog(name, download) {
  try {
    const data = stringify(await request(logPath(name)));
    if (download) {
      const url = URL.createObjectURL(new Blob([data], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = name.split("/").at(-1);
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return;
    }
    byId("log-content").textContent = data;
    byId("log-content").hidden = false;
    byId("log-status").textContent = name;
  } catch (error) {
    byId("log-status").textContent = error.messages?.join("\n") ?? error.message;
  }
}

async function refreshLogs() {
  byId("refresh-logs").disabled = true;
  try {
    const logs = await request("/logs");
    byId("logs").replaceChildren(...logs.map(({ name }) => {
      const item = document.createElement("li");
      const view = document.createElement("button");
      view.type = "button";
      view.textContent = "Xem";
      view.addEventListener("click", () => openLog(name, false));
      const download = document.createElement("button");
      download.type = "button";
      download.textContent = "Tải";
      download.addEventListener("click", () => openLog(name, true));
      item.className = "row";
      item.append(name, view, download);
      return item;
    }));
    byId("log-status").textContent = logs.length ? "" : "Chưa có nhật ký.";
  } catch (error) {
    byId("log-status").textContent = error.messages?.join("\n") ?? error.message;
  } finally {
    byId("refresh-logs").disabled = false;
  }
}

byId("connect").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = byId("token");
  const candidate = input.value.trim();
  const button = event.submitter;
  button.disabled = true;
  try {
    const data = await request("/agent", {}, candidate);
    token = candidate;
    input.value = "";
    render(data);
    byId("workspace").hidden = false;
    byId("save").disabled = false;
    showStatus("Đã tải cấu hình.");
    await refreshLogs();
  } catch (error) {
    showStatus("Kết nối thất bại.", error.messages ?? [error.message]);
  } finally {
    button.disabled = false;
  }
});

byId("settings").addEventListener("submit", async (event) => {
  event.preventDefault();
  byId("fields").disabled = true;
  byId("save").disabled = true;
  try {
    await request("/agent", { method: "PUT", body: JSON.stringify(readBundle()) });
    showStatus("Đã lưu cấu hình.");
    try {
      render(await request("/agent"));
    } catch (error) {
      showStatus("Đã lưu cấu hình. Không tải lại được bản đã lưu.", error.messages ?? [error.message]);
    }
  } catch (error) {
    showStatus("Lưu cấu hình thất bại.", error.messages ?? [error.message]);
  } finally {
    byId("save").disabled = false;
    byId("fields").disabled = false;
  }
});

byId("trial").addEventListener("submit", async (event) => {
  event.preventDefault();
  byId("run").disabled = true;
  const output = byId("outcome");
  output.hidden = false;
  output.textContent = "Đang chạy…";
  try {
    output.textContent = stringify(await request("/try", {
      method: "POST",
      body: JSON.stringify({ task: byId("task").value }),
    }));
    await refreshLogs();
  } catch (error) {
    output.textContent = error.messages?.join("\n") ?? error.message;
  } finally {
    byId("run").disabled = false;
  }
});

for (const button of document.querySelectorAll("[data-add]")) {
  button.addEventListener("click", () => addFile(button.dataset.add).focus());
}
byId("models").addEventListener("input", () => renderModels());
byId("model-file").addEventListener("change", async (event) => {
  const [file] = event.target.files;
  if (!file) return;
  try {
    byId("models").value = await file.text();
    renderModels();
  } catch (error) {
    showStatus("Không đọc được models.json.", [error.message]);
  }
});
byId("refresh-logs").addEventListener("click", refreshLogs);
