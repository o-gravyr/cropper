import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { open, ask, message } from "@tauri-apps/plugin-dialog";
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

const dropzone = document.getElementById("dropzone");
const pickBtn = document.getElementById("pick");
const refreshBtn = document.getElementById("refresh");
const progressWrap = document.getElementById("progress-wrap");
const progressEl = document.getElementById("progress");
const progressLabel = document.getElementById("progress-label");
const progressFile = document.getElementById("progress-file");
const summary = document.getElementById("summary");
const versionEl = document.getElementById("version");
const toast = document.getElementById("toast");

let busy = false;

function setBusy(b) {
  busy = b;
  pickBtn.disabled = b;
  refreshBtn.disabled = b;
}

function showToast(text) {
  toast.textContent = text;
  toast.hidden = false;
  requestAnimationFrame(() => toast.classList.add("show"));
  setTimeout(() => {
    toast.classList.remove("show");
    setTimeout(() => { toast.hidden = true; }, 200);
  }, 2200);
}

function resetUI() {
  progressWrap.hidden = true;
  progressEl.value = 0;
  progressEl.max = 1;
  progressLabel.textContent = "0 / 0";
  progressFile.textContent = "";
  summary.hidden = true;
  summary.classList.remove("error");
}

async function startProcessing(paths) {
  if (busy) return;
  if (!paths || paths.length === 0) return;
  resetUI();
  setBusy(true);
  progressWrap.hidden = false;
  progressFile.textContent = "Preparing…";

  try {
    const result = await invoke("process_paths", { paths });
    const { total, ok, errors, skipped_no_image } = result;

    if (skipped_no_image) {
      summary.hidden = false;
      summary.textContent = "No JPG, JPEG or PNG image found.";
    } else {
      summary.hidden = false;
      let line = `Done: ${ok} / ${total} image${total > 1 ? "s" : ""} cropped.`;
      if (errors && errors.length) {
        summary.classList.add("error");
        line += ` ${errors.length} error${errors.length > 1 ? "s" : ""}.`;
      }
      summary.textContent = line;
    }
  } catch (e) {
    summary.hidden = false;
    summary.classList.add("error");
    summary.textContent = `Error: ${e}`;
  } finally {
    progressFile.textContent = "";
    setBusy(false);
  }
}

// --- Native Tauri drag & drop ---
getCurrentWindow().onDragDropEvent((event) => {
  const { type } = event.payload;
  if (type === "enter" || type === "over") {
    dropzone.classList.add("dragover");
  } else if (type === "leave") {
    dropzone.classList.remove("dragover");
  } else if (type === "drop") {
    dropzone.classList.remove("dragover");
    startProcessing(event.payload.paths);
  }
});

// Prevent the browser from opening the image if dropped outside the zone
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => e.preventDefault());

// --- Folder button ---
pickBtn.addEventListener("click", async () => {
  const dir = await open({ directory: true, multiple: false });
  if (dir) startProcessing([dir]);
});

// --- Progress events from Rust ---
listen("cropper://progress", ({ payload }) => {
  progressEl.max = payload.total;
  progressEl.value = payload.current;
  progressLabel.textContent = `${payload.current} / ${payload.total}`;
  progressFile.textContent = payload.file;
});

// --- Updates ---
async function checkUpdate(silent) {
  try {
    const update = await check();
    if (update) {
      const yes = await ask(
        `A new version (${update.version}) is available.\n\nInstall it now? The app will restart.`,
        { title: "Update available", okLabel: "Install", cancelLabel: "Later" }
      );
      if (yes) {
        resetUI();
        setBusy(true);
        progressWrap.hidden = false;
        progressLabel.textContent = "Downloading…";
        let downloaded = 0;
        let contentLength = 1;
        await update.downloadAndInstall((event) => {
          if (event.event === "Started") {
            contentLength = event.data.contentLength || 1;
            progressEl.max = contentLength;
            progressEl.value = 0;
          } else if (event.event === "Progress") {
            downloaded += event.data.chunkLength;
            progressEl.value = downloaded;
            progressLabel.textContent = `${Math.round((downloaded / contentLength) * 100)}%`;
          } else if (event.event === "Finished") {
            progressLabel.textContent = "Installing…";
          }
        });
        await relaunch();
      }
    } else if (!silent) {
      showToast("App is up to date");
    }
  } catch (e) {
    if (!silent) {
      await message(`Could not check for updates: ${e}`, {
        title: "Error",
        kind: "error",
      });
    } else {
      console.warn("update check failed:", e);
    }
  }
}

refreshBtn.addEventListener("click", () => checkUpdate(false));

// --- Init ---
(async () => {
  try {
    versionEl.textContent = `v${await getVersion()}`;
  } catch {}
  checkUpdate(true);
})();
