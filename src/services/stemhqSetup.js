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

