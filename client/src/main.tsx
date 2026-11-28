import { MutationCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Component, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./theme.css";

/* Standalone QueryClient (replaces the SDK's shared `spaceQueryClient`).
   Conservative defaults: queries retry 3 times with backoff, stay fresh
   for 30s, and do not refetch on window focus. */
const NOTICE_ID = "wearwise-failure-notice";
function showFailureNotice(error: unknown): void {
  if (typeof document === "undefined" || document.body === null) return;
  const message =
    error instanceof Error && error.message ? error.message : "Something went wrong. Please try again.";
  let notice = document.getElementById(NOTICE_ID);
  if (notice === null) {
    notice = document.createElement("div");
    notice.id = NOTICE_ID;
    notice.setAttribute("role", "alert");
    Object.assign(notice.style, {
      position: "fixed",
      left: "16px",
      right: "16px",
      bottom: "calc(16px + env(safe-area-inset-bottom, 0px))",
      width: "fit-content",
      maxWidth: "480px",
      marginInline: "auto",
      pointerEvents: "none",
      padding: "12px 16px",
      borderRadius: "12px",
      background: "var(--text, #1c1c1e)",
      color: "var(--bg, #ffffff)",
      font: "500 15px/1.4 system-ui, -apple-system, sans-serif",
      whiteSpace: "pre-line",
      boxShadow: "0 6px 24px rgba(0, 0, 0, 0.2)",
      zIndex: "2147483647",
    });
    document.body.appendChild(notice);
  }
  notice.textContent = message;
  window.setTimeout(() => notice?.remove(), 6000);
}

const queryClient = new QueryClient({
  mutationCache: new MutationCache({
    onError: (error, _variables, _context, mutation) => {
      // A mutation with no `onError` of its own would otherwise fail
      // silently — show its readable message at the bottom of the page.
      if (mutation.options.onError === undefined && mutation.options.onSettled === undefined) {
        showFailureNotice(error);
      }
    },
  }),
  defaultOptions: {
    queries: {
      retry: 3,
      retryDelay: (attemptIndex) => Math.min(1000 * 2 ** attemptIndex, 30_000),
      staleTime: 30_000,
      refetchOnWindowFocus: false,
    },
  },
});

/* Last-resort error boundary: if anything throws while the app renders
   (a blocked-storage webview, a bad persisted value, a runtime quirk),
   the user gets a readable recovery screen with working actions —
   never a silent black page. */
class AppErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: unknown) {
    console.error("WearWise failed to render:", error);
  }
  private resetSavedState = () => {
    try { window.localStorage.removeItem("ww-user"); } catch { /* storage may be blocked */ }
    try { window.localStorage.removeItem("ww-session"); } catch { /* storage may be blocked */ }
    try { window.localStorage.removeItem("ww-theme"); } catch { /* storage may be blocked */ }
    window.location.reload();
  };
  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: 24, background: "#f6f2ea", color: "#17150f", fontFamily: "system-ui, sans-serif" }}>
        <div style={{ maxWidth: 420, textAlign: "center" }}>
          <p style={{ fontSize: 28, fontWeight: 700, margin: "0 0 8px" }}>WearWise hit a snag</p>
          <p style={{ fontSize: 15, lineHeight: 1.55, color: "#6d675c", margin: "0 0 24px" }}>
            The app couldn’t finish loading on this device. Reloading usually fixes it — and if it doesn’t, resetting the saved sign-in and theme will.
          </p>
          <div style={{ display: "flex", gap: 10, justifyContent: "center", flexWrap: "wrap" }}>
            <button type="button" onClick={() => window.location.reload()}
              style={{ minHeight: 44, padding: "10px 22px", borderRadius: 999, border: "none", background: "#9a7433", color: "#fffaf0", fontSize: 14, fontWeight: 700, cursor: "pointer" }}>
              Reload WearWise
            </button>
            <button type="button" onClick={this.resetSavedState}
              style={{ minHeight: 44, padding: "10px 22px", borderRadius: 999, border: "1px solid #d8d0ba", background: "transparent", color: "#17150f", fontSize: 14, fontWeight: 600, cursor: "pointer" }}>
              Reset saved sign-in &amp; theme
            </button>
          </div>
        </div>
      </div>
    );
  }
}

const rootEl = document.querySelector<HTMLElement>("[data-generated-space-root]");
if (!rootEl) {
  throw new Error("missing generated space root element");
}

// Keep `<QueryClientProvider client={queryClient}>` wrapping the app,
// and keep BOTH the `hatch-space-root` class AND the
// `data-hatch-space-root` attribute on the outer div (the theme's
// safe-area styling selects on them) — dropping either breaks layout
// silently.
createRoot(rootEl).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <div className="hatch-space-root" data-hatch-space-root>
        <AppErrorBoundary>
          <App />
        </AppErrorBoundary>
      </div>
    </QueryClientProvider>
  </StrictMode>,
);
