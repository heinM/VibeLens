import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api } from "../../ipc/commands";
import { useWorkspaceStore, type WorkspaceTab } from "../../store/useWorkspaceStore";
import { NO_TX, closePrompt, countOpenTransactions } from "../../lib/txState";
import { useTxStore } from "../../store/useTxStore";
import { ConfirmDialog } from "../ui";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/**
 * Unsaved-work protection, UI side.
 * - Reports the number of dirty tabs to Rust, which guards window close and ⌘Q with a native dialog
 *   (see `src-tauri/src/lifecycle.rs`; it works even if this UI has crashed).
 * - Reports the number of tabs with an open PostgreSQL transaction the same way: quitting rolls them
 *   back, so the same dialog asks first.
 * - ⌘W (macOS menu → `vg://menu` "close-tab") / Ctrl+W elsewhere closes the active tab, asking first
 *   when it has unsaved changes or an open transaction. It never closes the window.
 */
export function CloseGuard() {
  const [closing, setClosing] = useState<WorkspaceTab | null>(null);

  useEffect(() => {
    let last = -1;
    const report = (tabs: WorkspaceTab[]) => {
      const n = tabs.reduce((acc, t) => acc + (t.dirty ? 1 : 0), 0);
      if (n === last) return;
      last = n;
      void api.appSetUnsaved(n).catch(() => {}); // not in Tauri (browser preview/tests): nothing to guard
    };
    report(useWorkspaceStore.getState().tabs);
    return useWorkspaceStore.subscribe((s) => report(s.tabs));
  }, []);

  // Once, when the UI starts: tell the engine which tabs exist, so that a session kept for a tab
  // that was not restored (the UI was reloaded while it was open) is released and rolled back.
  // Only with the restored tab list in hand: an empty list would release every tab's session.
  useEffect(() => {
    if (!useWorkspaceStore.persist.hasHydrated()) return;
    void api.pgTabsSweep(useWorkspaceStore.getState().tabs.map((t) => t.id)).catch(() => {});
  }, []);

  useEffect(() => {
    let last = -1;
    const report = () => {
      const n = countOpenTransactions(
        useWorkspaceStore.getState().tabs.map((t) => t.id),
        useTxStore.getState().byTab,
      );
      if (n === last) return;
      last = n;
      void api.appSetOpenTransactions(n).catch(() => {});
    };
    report();
    const offTx = useTxStore.subscribe(report);
    const offTabs = useWorkspaceStore.subscribe(report);
    return () => {
      offTx();
      offTabs();
    };
  }, []);

  useEffect(() => {
    const closeActive = () => {
      const ws = useWorkspaceStore.getState();
      const t = ws.activeTab();
      if (!t) return;
      const tx = useTxStore.getState().byTab[t.id]?.tx ?? NO_TX;
      if (closePrompt(t.title, t.dirty, tx)) setClosing(t);
      else ws.closeTab(t.id);
    };
    let unlisten: (() => void) | undefined;
    let disposed = false;
    listen<string>("vg://menu", (e) => {
      if (e.payload === "close-tab") closeActive();
    })
      .then((u) => (disposed ? u() : (unlisten = u)))
      .catch(() => {});
    // macOS gets ⌘W from the native menu (it fires before the webview sees the key).
    const onKey = (e: KeyboardEvent) => {
      if (IS_MAC || !e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.key.toLowerCase() !== "w") return;
      e.preventDefault();
      closeActive();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener("keydown", onKey, true);
    };
  }, []);

  const tx = useTxStore((s) => (closing ? s.byTab[closing.id]?.tx : undefined)) ?? NO_TX;
  const prompt = closing ? closePrompt(closing.title, closing.dirty, tx) : null;
  return (
    <ConfirmDialog
      open={closing !== null}
      title={prompt?.title ?? "Discard unsaved changes?"}
      confirmText={prompt?.confirmText ?? "Discard"}
      danger
      onCancel={() => setClosing(null)}
      onConfirm={() => {
        if (closing) useWorkspaceStore.getState().closeTab(closing.id);
        setClosing(null);
      }}
      body={<p>{prompt?.body}</p>}
    />
  );
}
