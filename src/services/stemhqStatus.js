// Whether the BS-RoFormer SW separation can run on this computer, as one
// answer the whole page shares: the Generate consoles (which separation a
// run uses), the Library queue and Settings. undefined until the first
// answer arrives; null outside the desktop app. The main process keeps the
// tool's check, so asking again is cheap unless refresh asks the tool itself.
// Components read it with src/hooks/useStemhqStatus.js.
import { getStemhqStatus } from "./generation.js";

let status;
let pending = null;
const listeners = new Set();

function publish(next) {
  status = next;
  for (const listener of listeners) listener(next);
}

export function stemhqStatusNow() {
  return status;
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
