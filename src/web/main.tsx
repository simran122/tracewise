import { StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App.js";
import { establishSession } from "./shared/api/session.js";
import "./shared/lib/theme.js";
import "./shared/styles/main.scss";

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root");

createRoot(root).render(
  <StrictMode>
    <Suspense fallback={null}>
      <App session={establishSession()} />
    </Suspense>
  </StrictMode>,
);
