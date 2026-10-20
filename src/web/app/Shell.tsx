import { APP_NAME } from "../../shared/constants.js";
import { Outlet, useRouterState } from "@tanstack/react-router";
import { type ReactElement, Suspense, lazy, useState } from "react";
import { overlay } from "../features/palette/palette-state.js";
import { useLiveStream } from "../shared/api/live-stream.js";
import { useSettings } from "../shared/api/queries.js";
import { useStore } from "../shared/lib/store.js";
import { newRunDialog, railCollapsed } from "./ui-state.js";
import { useShortcuts } from "../features/palette/useShortcuts.js";
import { cx } from "../shared/lib/cx.js";
import { Button } from "../shared/ui/Button.js";
import { HealthBanner } from "./HealthBanner.js";
import { Rail } from "./Rail.js";

// Opened on demand, so their code (forms, palette) stays out of the first load.
const NewRunDialog = lazy(() =>
  import("../features/runs/NewRunDialog.js").then((m) => ({ default: m.NewRunDialog })),
);
const KeyboardOverlays = lazy(() =>
  import("../features/palette/CommandPalette.js").then((m) => ({ default: m.KeyboardOverlays })),
);

export const Shell = (): ReactElement => {
  useShortcuts();
  useLiveStream();
  // Settings are app-wide: loaded with the app, so New run (and the chat's times) never wait for them.
  useSettings();
  const newRunOpen = useStore(newRunDialog).open;
  const overlayOpen = useStore(overlay) !== "none";
  const [railOpen, setRailOpen] = useState(false);
  const collapsed = useStore(railCollapsed);
  const path = useRouterState({ select: (state) => state.location.pathname });
  const [seenPath, setSeenPath] = useState(path);
  if (seenPath !== path) {
    // Navigating closes the mobile drawer.
    setSeenPath(path);
    setRailOpen(false);
  }
  return (
    <div className={cx("app", railOpen && "rail-open", collapsed && "rail-collapsed")}>
      <Rail
        onNavigate={() => {
          setRailOpen(false);
        }}
      />
      {railOpen ? (
        <button
          type="button"
          className="rail-scrim"
          aria-label="Close menu"
          onClick={() => {
            setRailOpen(false);
          }}
        />
      ) : null}
      <main className="page">
        <div className="mobile-bar">
          <Button
            variant="ghost"
            icon="menu"
            aria-label="Open menu"
            aria-expanded={railOpen}
            onClick={() => {
              setRailOpen(true);
            }}
          />
          <span className="brand-name">{APP_NAME}</span>
        </div>
        <HealthBanner />
        <Outlet />
      </main>
      <Suspense fallback={null}>
        {newRunOpen ? <NewRunDialog /> : null}
        {overlayOpen ? <KeyboardOverlays /> : null}
      </Suspense>
    </div>
  );
};
