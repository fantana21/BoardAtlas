import { useCallback, useState } from "react";

// A piece of UI state that survives reloads (localStorage, when the browser allows it).
export function usePref<T extends string | boolean | number>(key: string, initial: T) {
  const [v, setV] = useState<T>(() => {
    try {
      const s = localStorage.getItem(`kv.${key}`);
      return s === null ? initial : (JSON.parse(s) as T);
    } catch {
      return initial;
    }
  });
  const set = useCallback(
    (x: T) => {
      setV(x);
      try {
        localStorage.setItem(`kv.${key}`, JSON.stringify(x));
      } catch {
        /* storage unavailable (file:// in some browsers) */
      }
    },
    [key],
  );
  return [v, set] as const;
}
