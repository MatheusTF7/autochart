import { useCallback, useEffect, useRef, useState } from "react";
import { cancelStemhqSetup, fetchVocalSplitModel, getStemhqDetails, getStemhqSetup, importStemhqModel, importVocalSplitModel, removeStemhqModel, removeVocalSplitModel, startStemhqSetup } from "../services/stemhqSetup.js";
import { t } from "../i18n/index.js";
import { loadStemhqStatus, setStemhqStatus } from "../services/stemhqStatus.js";
import { electronEngine } from "../services/runtimeBridge.js";

export function useStemhqManagement() {
  const [details, setDetails] = useState(null);
  const [setup, setSetup] = useState({ phase: "idle", log: "" });
  const [checking, setChecking] = useState(true);
  const [operating, setOperating] = useState("");
  const [error, setError] = useState("");
  // "imported" once a model file was checked and put in place.
  const [notice, setNotice] = useState("");
  const alive = useRef(false);
  const sequence = useRef(0);
  const pollNow = useRef(() => {});
  // fresh asks the tool again (it imports torch): Check again, Diagnostics.
  // Otherwise main's kept answer, as when the page opens or a setup ends
  // (its final check is kept).
  const refresh = useCallback(async ({ fresh = false } = {}) => {
    const seq = ++sequence.current;
    setChecking(true);
    try {
      const next = await getStemhqDetails({ refresh: fresh });
      if (!alive.current || seq !== sequence.current) return;
      setDetails(next);
      // Read during a setup, the tool is "not ready" only for now: Generate
      // and the queue wait for the setup's own answer instead.
      if (next && !next.preparing) setStemhqStatus(next);
      setError("");
    } catch (err) {
      if (alive.current && seq === sequence.current) setError(err.message);
    } finally {
      if (alive.current && seq === sequence.current) setChecking(false);
    }
  }, []);
  useEffect(() => electronEngine()?.onStemhqSetupChange?.((change) => {
    if (change?.phase === "idle") void refresh();
  }), [refresh]);
  useEffect(() => {
    alive.current = true;
    void refresh();
    let disposed = false;
    let timer;
    let previousPhase;
    // Follows a running setup's log each second; idle, it asks once (a
    // setup can only start from here, or be running already after a reload).
    async function poll() {
      clearTimeout(timer);
      try {
        const next = await getStemhqSetup();
        if (disposed) return;
        setSetup(next);
        if (["succeeded", "failed"].includes(next.phase) && previousPhase === "running") void refresh();
        previousPhase = next.phase;
        if (next.phase === "running") timer = setTimeout(poll, 1000);
      } catch (err) {
        if (!disposed) setError(err.message);
      }
    }
    pollNow.current = () => { if (!disposed) void poll(); };
    void poll();
    return () => { disposed = true; alive.current = false; sequence.current++; clearTimeout(timer); pollNow.current = () => {}; };
  }, [refresh]);
  async function prepare() {
    setOperating("preparing");
    setError("");
    try {
      setSetup(await startStemhqSetup());
      // Generate and the queue hold until the setup's answer (main waits).
      void loadStemhqStatus({ refresh: true });
      pollNow.current();
    }
    catch (err) { setError(err.message); }
    finally { if (alive.current) setOperating(""); }
  }
  async function cancel() {
    setError("");
    try {
      const next = await cancelStemhqSetup();
      if (next && alive.current) setSetup(next);
    } catch (err) {
      if (alive.current) setError(err.message);
    }
  }
  async function remove() {
    setOperating("removing");
    setError("");
    let failure = "";
    try {
      await removeStemhqModel();
      // A previous successful setup is no longer the current model state.
      setDetails((current) => current ? { ...current, ready: false, model: { ...current.model, downloaded: false, partial: false, bytes: 0 } } : current);
      setStemhqStatus({ ...(details || {}), ready: false });
    } catch (err) { failure = err.message; }
    finally {
      // Removal forgets main's kept answer: this asks the tool again.
      await refresh();
      if (alive.current) { setOperating(""); if (failure) setError(failure); }
    }
  }
  // A copy of the checkpoint the person has (Autochart never hosts the
  // weights): main picks the file and the tool checks it by sha256.
  async function importFile() {
    setOperating("importing");
    setError("");
    setNotice("");
    let failure = "";
    let imported = false;
    try {
      const result = await importStemhqModel({ title: t("Choose the BS-RoFormer SW checkpoint"), buttonLabel: t("Use this file") });
      imported = Boolean(result?.imported);
    } catch (err) { failure = err.message; }
    finally {
      // After a check main forgot its kept answer, so this asks the tool
      // again; a canceled pick changed nothing.
      if (imported || failure) await refresh();
      if (alive.current) {
        setOperating("");
        if (failure) setError(failure);
        else if (imported) setNotice("imported");
      }
    }
  }
  // The lead/backing model (automatic harmonies): download, a copy the
  // person has, removal. Each asks the tool again afterwards (main forgot its
  // kept answer), so Generate reads whether harmonies can run.
  async function splitAction(kind, run, done) {
    setOperating(kind);
    setError("");
    setNotice("");
    let failure = "";
    let outcome = null;
    try { outcome = await run(); } catch (err) { failure = err.message; }
    finally {
      if (!outcome?.canceled) await refresh();
      if (alive.current) {
        setOperating("");
        if (failure) setError(failure);
        else if (!outcome?.canceled && done) setNotice(done);
      }
    }
  }
  const fetchSplit = () => splitAction("split-fetching", fetchVocalSplitModel, "split-ready");
  const importSplit = () => splitAction("split-importing", () => importVocalSplitModel({ title: t("Choose the lead/backing checkpoint"), buttonLabel: t("Use this file") }), "split-ready");
  const removeSplit = () => splitAction("split-removing", removeVocalSplitModel, "");
  return { details, setup, checking, operating, error, notice, refresh, prepare, cancel, remove, importFile, fetchSplit, importSplit, removeSplit, preparing: operating === "preparing" || setup.phase === "running" };
}
