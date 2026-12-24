import { useEffect, useState } from "react";

export type WakeLockStatus = "unsupported" | "active" | "released" | "error";

interface SentinelLike {
  readonly released?: boolean;
  release(): Promise<void>;
  addEventListener?(type: "release", listener: () => void): void;
  removeEventListener?(type: "release", listener: () => void): void;
}

interface WakeLockLike {
  request(type: "screen"): Promise<SentinelLike>;
}

function wakeLockApi(): WakeLockLike | null {
  try {
    const nav = typeof navigator === "undefined" ? undefined : (navigator as Navigator & { wakeLock?: WakeLockLike });
    const wl = nav?.wakeLock;
    return wl && typeof wl.request === "function" ? wl : null;
  } catch {
    return null;
  }
}

const isVisible = () => typeof document === "undefined" || document.visibilityState === "visible";

function safeRelease(s: SentinelLike) {
  try {
    void Promise.resolve(s.release()).catch(() => {});
  } catch {
    // never throw
  }
}

/**
 * Keeps the screen on while `active`, through the Screen Wake Lock API. Browsers drop the lock
 * when the page is hidden, so it is requested again when the page becomes visible. Released when
 * `active` turns false or on unmount. Feature-detected; never throws.
 */
export function useWakeLock(active: boolean): WakeLockStatus {
  const [status, setStatus] = useState<WakeLockStatus>(() => (wakeLockApi() ? "released" : "unsupported"));

  useEffect(() => {
    const api = wakeLockApi();
    if (!api) {
      setStatus("unsupported");
      return;
    }
    if (!active) {
      setStatus("released");
      return;
    }

    let disposed = false;
    let sentinel: SentinelLike | null = null;
    let pending = false;

    const onRelease = () => {
      if (disposed) return;
      sentinel = null;
      setStatus("released");
    };

    const acquire = async () => {
      if (disposed || pending || !isVisible()) return;
      if (sentinel && !sentinel.released) return;
      pending = true;
      try {
        const s = await api.request("screen");
        if (disposed) {
          safeRelease(s);
          return;
        }
        sentinel = s;
        s.addEventListener?.("release", onRelease);
        setStatus("active");
      } catch {
        if (!disposed) setStatus("error");
      } finally {
        pending = false;
      }
    };

    const onVisibility = () => {
      if (isVisible()) void acquire();
    };

    void acquire();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibility);
      if (sentinel) {
        try {
          sentinel.removeEventListener?.("release", onRelease);
        } catch {
          // never throw
        }
        safeRelease(sentinel);
        sentinel = null;
      }
    };
  }, [active]);

  return status;
}
