// Whether the BS-RoFormer SW separation can run on this computer, as one
// answer the whole page shares: the Generate consoles (which separation a
// run uses), the Library queue and Settings. undefined until the first
// answer arrives; null outside the desktop app. The main process keeps the
// tool's check, so asking again is cheap unless refresh asks the tool itself.
// Components read it with src/hooks/useStemhqStatus.js.
import { getStemhqStatus } from "./generation.js";
import { electronEngine } from "./runtimeBridge.js";

let status;
let pending = null;
const listeners = new Set();

// The SW setup (Settings) runs in main and outlives the page that started
// it: when it ends, its final check is the new answer for every page, Settings
// open or not, after a renderer reload too. A run with no final check
// (it failed before one) asks the tool again.
const setupWaiters = new Set();
electronEngine()?.onStemhqSetupChange?.((change) => {
  if (change?.status) setStemhqStatus(change.status);
  else void loadStemhqStatus({ refresh: true });
  // After the new answer is in (or being asked for), so a waiter reads it.
  for (const wake of setupWaiters) wake();
});

// Whether an SW setup is running now (in main, whoever started it).
export async function stemhqSetupRunning() {
  try {
    return (await electronEngine()?.stemhqSetupStatus?.())?.phase === "running";
  } catch {
    return false;
  }
}

// Resolves when a setup ends, or after `pollMs` at the latest (the caller
// asks stemhqSetupRunning again: an end missed by a reload isn't waited out).
export function whenStemhqSetupEnds(pollMs = 5000) {
  return new Promise((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      setupWaiters.delete(wake);
      resolve();
    };
    const timer = setTimeout(wake, pollMs);
    setupWaiters.add(wake);
  });
}

function publish(next) {
  status = next;
  for (const listener of listeners) listener(next);
}

export function stemhqStatusNow() {
  return status;
}

// The management check also verifies readiness. Share its answer immediately
// with Generate/Library, without importing torch a second time.
export function setStemhqStatus(next) {
  pending = null;
  publish(next);
}

export function loadStemhqStatus({ refresh = false } = {}) {
  if (!refresh && status !== undefined) return Promise.resolve(status);
  if (!refresh && pending) return pending;
  if (refresh) publish(undefined);
  const request = getStemhqStatus({ refresh }).then(
    (next) => next,
    () => null
  ).then((next) => {
    // A refresh asked meanwhile has the newer answer.
    if (pending !== request) return pending || stemhqStatusNow();
    pending = null;
    publish(next);
    return next;
  });
  pending = request;
  return request;
}

// Called with each new answer (undefined while a refresh is out); returns
// the unsubscribe.
export function subscribeStemhqStatus(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
