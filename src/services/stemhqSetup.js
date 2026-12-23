// Temporary Python setup, owned by main so navigation/reloads don't restart it.
import { electronEngine } from "./runtimeBridge.js";

export async function getStemhqSetup() {
  return await electronEngine()?.stemhqSetupStatus?.() || { phase: "idle", log: "" };
}

export async function startStemhqSetup() {
  if (!electronEngine()?.stemhqSetup) throw new Error("SW setup is only available in the desktop app.");
  return electronEngine().stemhqSetup();
}

// refresh asks the tool again (it imports torch); otherwise the kept answer.
export async function cancelStemhqSetup() {
  return electronEngine()?.stemhqCancelSetup?.() || null;
}

export async function getStemhqDetails({ refresh = false } = {}) {
  return await electronEngine()?.stemhqDetails?.({ refresh: Boolean(refresh) }) || null;
}

export async function removeStemhqModel() {
  return electronEngine().stemhqRemoveModel();
}


// A copy of the SW checkpoint the person has: main opens the file dialog
// (labels are its title and button) and checks the file by sha256.
// Resolves { imported: true } or { canceled: true }.
export async function importStemhqModel(labels) {
  if (!electronEngine()?.stemhqImportModel) throw new Error("Using a model file is only available in the desktop app.");
  return electronEngine().stemhqImportModel(labels);
}

// The lead/backing model for automatic harmonies (src/data/harmonies.js):
// downloaded by the SW tool in its environment, or a copy the person has.
export async function fetchVocalSplitModel() {
  if (!electronEngine()?.stemhqFetchVocalSplit) throw new Error("The lead/backing model is only available in the desktop app.");
  return electronEngine().stemhqFetchVocalSplit();
}

export async function removeVocalSplitModel() {
  return electronEngine().stemhqRemoveVocalSplit();
}

export async function importVocalSplitModel(labels) {
  if (!electronEngine()?.stemhqImportVocalSplit) throw new Error("Using a model file is only available in the desktop app.");
  return electronEngine().stemhqImportVocalSplit(labels);
}
