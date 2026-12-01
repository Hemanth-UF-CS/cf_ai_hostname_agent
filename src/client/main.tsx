import { StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

function workspaceId(): string {
  const key = "hostname-agent-workspace";
  let id = localStorage.getItem(key);
  if (!id) localStorage.setItem(key, (id = crypto.randomUUID()));
  return id;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Suspense fallback={<p className="loading">Opening workspace…</p>}>
      <App workspace={workspaceId()} />
    </Suspense>
  </StrictMode>
);
