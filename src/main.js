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
  progressFile.textContent = "Préparation…";

  try {
    const result = await invoke("process_paths", { paths });
    const { total, ok, errors, skipped_no_image } = result;

    if (skipped_no_image) {
      summary.hidden = false;
      summary.textContent = "Aucune image JPG, JPEG ou PNG trouvée.";
    } else {
      summary.hidden = false;
      let line = `Terminé : ${ok} / ${total} image${total > 1 ? "s" : ""} recadrée${ok > 1 ? "s" : ""}.`;
      if (errors && errors.length) {
        summary.classList.add("error");
        line += ` ${errors.length} erreur${errors.length > 1 ? "s" : ""}.`;
      }
      summary.textContent = line;
    }
  } catch (e) {
    summary.hidden = false;
    summary.classList.add("error");
    summary.textContent = `Erreur : ${e}`;
  } finally {
    progressFile.textContent = "";
    setBusy(false);
  }
}

// --- Drag & drop natif Tauri ---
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

// Empêcher le navigateur d'ouvrir l'image si elle est lâchée hors zone
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => e.preventDefault());

// --- Bouton dossier ---
pickBtn.addEventListener("click", async () => {
  const dir = await open({ directory: true, multiple: false });
  if (dir) startProcessing([dir]);
});

// --- Progress events depuis Rust ---
listen("cropper://progress", ({ payload }) => {
  progressEl.max = payload.total;
  progressEl.value = payload.current;
  progressLabel.textContent = `${payload.current} / ${payload.total}`;
  progressFile.textContent = payload.file;
});

// --- Mises à jour ---
async function checkUpdate(silent) {
  try {
    const update = await check();
    if (update) {
      const yes = await ask(
        `Une nouvelle version (${update.version}) est disponible.\n\nL'installer maintenant ? L'application redémarrera.`,
        { title: "Mise à jour disponible", okLabel: "Installer", cancelLabel: "Plus tard" }
      );
      if (yes) {
        resetUI();
        setBusy(true);
        progressWrap.hidden = false;
        progressLabel.textContent = "Téléchargement…";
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
            progressLabel.textContent = "Installation…";
          }
        });
        await relaunch();
      }
    } else if (!silent) {
      showToast("Application à jour");
    }
  } catch (e) {
    if (!silent) {
      await message(`Impossible de vérifier les mises à jour : ${e}`, {
        title: "Erreur",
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
