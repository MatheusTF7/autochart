import { useEffect, useState } from "react";
import { loadStemhqStatus, stemhqStatusNow, subscribeStemhqStatus } from "../services/stemhqStatus.js";

// Whether the BS-RoFormer SW separation can run here (src/services/stemhqStatus.js):
// undefined while the answer is out, null outside the desktop app. The first
// component to ask loads it.
export function useStemhqStatus() {
  const [value, setValue] = useState(stemhqStatusNow);
  useEffect(() => {
    const unsubscribe = subscribeStemhqStatus(setValue);
    setValue(stemhqStatusNow());
    if (stemhqStatusNow() === undefined) void loadStemhqStatus();
    return unsubscribe;
  }, []);
  return value;
}
