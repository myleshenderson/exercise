import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { useWakeLock } from "./useWakeLock.js";

class FakeSentinel extends EventTarget {
  released = false;
  release = vi.fn(async () => {
    if (this.released) return;
    this.released = true;
    this.dispatchEvent(new Event("release"));
  });
}

function installWakeLock(request?: () => Promise<FakeSentinel>) {
  const sentinels: FakeSentinel[] = [];
  const api = {
    request: vi.fn(
      request ??
        (async () => {
          const s = new FakeSentinel();
          sentinels.push(s);
          return s;
        }),
    ),
  };
  Object.defineProperty(navigator, "wakeLock", { value: api, configurable: true });
  return { api, sentinels };
}

let visibility: DocumentVisibilityState = "visible";
Object.defineProperty(document, "visibilityState", { get: () => visibility, configurable: true });

function setVisibility(v: DocumentVisibilityState) {
  visibility = v;
  document.dispatchEvent(new Event("visibilitychange"));
}

afterEach(() => {
  visibility = "visible";
  delete (navigator as unknown as Record<string, unknown>).wakeLock;
});

test("unsupported when navigator.wakeLock is missing, and never throws", () => {
  const { result, rerender, unmount } = renderHook((a: boolean) => useWakeLock(a), { initialProps: true });
  expect(result.current).toBe("unsupported");
  rerender(false);
  expect(result.current).toBe("unsupported");
  unmount();
});

test("acquires while active and releases when inactive", async () => {
  const { api, sentinels } = installWakeLock();
  const { result, rerender } = renderHook((a: boolean) => useWakeLock(a), { initialProps: false });
  expect(result.current).toBe("released");
  expect(api.request).not.toHaveBeenCalled();

  rerender(true);
  await waitFor(() => expect(result.current).toBe("active"));
  expect(api.request).toHaveBeenCalledWith("screen");

  rerender(false);
  expect(sentinels[0].release).toHaveBeenCalled();
  await waitFor(() => expect(result.current).toBe("released"));
});

test("re-acquires when the page becomes visible again after the browser dropped the lock", async () => {
  const { api, sentinels } = installWakeLock();
  const { result } = renderHook(() => useWakeLock(true));
  await waitFor(() => expect(result.current).toBe("active"));

  // the browser drops the lock when the page is hidden
  await act(async () => {
    setVisibility("hidden");
    await sentinels[0].release();
  });
  expect(result.current).toBe("released");
  expect(api.request).toHaveBeenCalledTimes(1);

  await act(async () => {
    setVisibility("visible");
  });
  await waitFor(() => expect(result.current).toBe("active"));
  expect(api.request).toHaveBeenCalledTimes(2);

  // visible again while the lock is still held: no second request
  await act(async () => {
    setVisibility("visible");
  });
  expect(api.request).toHaveBeenCalledTimes(2);
});

test("releases on unmount", async () => {
  const { sentinels } = installWakeLock();
  const { result, unmount } = renderHook(() => useWakeLock(true));
  await waitFor(() => expect(result.current).toBe("active"));
  unmount();
  expect(sentinels[0].release).toHaveBeenCalledTimes(1);
});

test("a request that resolves after unmount is released at once", async () => {
  let resolve!: (s: FakeSentinel) => void;
  installWakeLock(() => new Promise((r) => (resolve = r)));
  const { unmount } = renderHook(() => useWakeLock(true));
  unmount();
  const late = new FakeSentinel();
  await act(async () => resolve(late));
  expect(late.release).toHaveBeenCalled();
});

test("a rejected request reports error without throwing", async () => {
  installWakeLock(() => Promise.reject(new DOMException("no", "NotAllowedError")));
  const { result } = renderHook(() => useWakeLock(true));
  await waitFor(() => expect(result.current).toBe("error"));
});

test("does not request while the page is hidden", async () => {
  visibility = "hidden";
  const { api } = installWakeLock();
  const { result } = renderHook(() => useWakeLock(true));
  await act(async () => {});
  expect(api.request).not.toHaveBeenCalled();
  expect(result.current).toBe("released");
});

test("a release that throws is swallowed", async () => {
  const { sentinels } = installWakeLock();
  const { result, unmount } = renderHook(() => useWakeLock(true));
  await waitFor(() => expect(result.current).toBe("active"));
  sentinels[0].release.mockImplementation(() => {
    throw new Error("boom");
  });
  expect(() => unmount()).not.toThrow();
});
