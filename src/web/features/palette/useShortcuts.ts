import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { openNewRun } from "../../app/ui-state.js";
import { openOverlay } from "./palette-state.js";
import { GO_TO, isTypingTarget } from "./shortcuts.js";

const SEQUENCE_MS = 1200;

/** Global keyboard shortcuts. ⌘K works everywhere; single keys only when you're not typing. */
export const useShortcuts = (): void => {
  const navigate = useNavigate();
  useEffect(() => {
    let pendingGo = 0;
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        openOverlay("palette");
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event.target)) return;
      const key = event.key.toLowerCase();
      const target = Date.now() - pendingGo < SEQUENCE_MS ? GO_TO[key] : undefined;
      pendingGo = 0;
      if (target) {
        event.preventDefault();
        void navigate({ to: target.path });
        return;
      }
      const single: Readonly<Record<string, () => void>> = {
        g: () => {
          pendingGo = Date.now();
        },
        n: () => {
          openNewRun();
        },
        "?": () => {
          openOverlay("shortcuts");
        },
      };
      const action = single[event.key === "?" ? "?" : key];
      if (!action) return;
      event.preventDefault();
      action();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [navigate]);
};
