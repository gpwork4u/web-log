let currentRules = [];
let currentDefault = "allow";

function bytes(n) {
  if (n == null) return "?";
  if (n < 1024) return n + "B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + "K";
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + "M";
  return (n / 1024 / 1024 / 1024).toFixed(2) + "G";
}

async function refresh() {
  const s = await chrome.runtime.sendMessage({ type: "getState" });
  currentRules = s.rules || [];
  currentDefault = s.defaultAction || "allow";
  document.getElementById("defaultAction").value = currentDefault;

  const btn = document.getElementById("toggle");
  btn.textContent = s.enabled ? "Stop capturing" : "Start capturing";
  btn.className = s.enabled ? "danger" : "primary";

  let statusText = `${s.enabled ? "🟢 capturing" : "⚪️ stopped"}  queue:${s.queued}`;
  try {
    const r = await chrome.runtime.sendMessage({ type: "collectorStatus" });
    if (r?.ok) {
      const st = r.status;
      statusText += `\nbuffer: ${st.count} events / ${bytes(st.bytes)} (max ${bytes(st.maxBytes)})`;
      statusText += `\ntotal:${st.totalReceived}  dropped:${st.totalDropped}`;
    } else {
      statusText += "\n⚠️ collector offline";
    }
  } catch {
    statusText += "\n⚠️ collector offline";
  }
  document.getElementById("status").textContent = statusText;

  renderRules();
}

function renderRules() {
  const root = document.getElementById("rules");
  root.innerHTML = "";
  if (!currentRules.length) {
    root.innerHTML = '<div class="meta">沒有規則 — 行為照 default action。</div>';
    return;
  }
  currentRules.forEach((r, i) => {
    const div = document.createElement("div");
    div.className = "rule";
    const parts = [
      r.action,
      r.host && `host=${r.host}`,
      r.pathPrefix && `path=${r.pathPrefix}`,
      r.method && `m=${r.method}`,
      r.urlRegex && `re=${r.urlRegex}`,
    ].filter(Boolean);
    div.textContent = parts.join("  ");
    const x = document.createElement("button");
    x.textContent = "×";
    x.style.cssText = "float:right;padding:0 6px";
    x.onclick = () => { currentRules.splice(i, 1); saveRules(); };
    div.appendChild(x);
    root.appendChild(div);
  });
}

async function saveRules() {
  await chrome.runtime.sendMessage({
    type: "setRules",
    rules: currentRules,
    defaultAction: currentDefault,
  });
  refresh();
}

document.getElementById("toggle").onclick = async () => {
  await chrome.runtime.sendMessage({ type: "toggle" });
  refresh();
};
document.getElementById("flush").onclick = async () => {
  await chrome.runtime.sendMessage({ type: "flushNow" });
  refresh();
};
document.getElementById("clear").onclick = async () => {
  await chrome.runtime.sendMessage({ type: "clearCollector" });
  refresh();
};
document.getElementById("defaultAction").onchange = (e) => {
  currentDefault = e.target.value;
  saveRules();
};
document.getElementById("addRule").onclick = () => {
  const r = {
    action: document.getElementById("newAction").value,
    host: document.getElementById("newHost").value.trim(),
    pathPrefix: document.getElementById("newPath").value.trim(),
    method: document.getElementById("newMethod").value.trim(),
    urlRegex: document.getElementById("newRegex").value.trim(),
  };
  Object.keys(r).forEach((k) => { if (!r[k]) delete r[k]; });
  if (!r.host && !r.pathPrefix && !r.method && !r.urlRegex) return;
  currentRules.push(r);
  ["newHost", "newPath", "newMethod", "newRegex"].forEach((id) => (document.getElementById(id).value = ""));
  saveRules();
};

refresh();
setInterval(refresh, 2000);
