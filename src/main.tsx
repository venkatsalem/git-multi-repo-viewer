import React from "react";
import ReactDOM from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import "./styles/jetbrains-mono.css";
import "./styles.css";
import { App } from "./App";
import { createTauriGitApi } from "./lib/tauriGitApi";

let windowShown = false;
const showTimers: number[] = [];

function showWindowOnce() {
  if (windowShown) return;
  windowShown = true;
  while (showTimers.length > 0) {
    window.clearTimeout(showTimers.pop()!);
  }
  void invoke("show_window").catch(() => {});
}

function revealWindowAfterFirstPaint() {
  showTimers.push(window.setTimeout(showWindowOnce, 120));
  requestAnimationFrame(() => {
    requestAnimationFrame(showWindowOnce);
  });
}

async function bootstrap() {
  // Always show the window even if bootstrap or React throws, or if WebView2
  // pauses requestAnimationFrame while the window starts hidden.
  showTimers.push(window.setTimeout(showWindowOnce, 800));
  try {
    window.gitViewer = await createTauriGitApi();
    ReactDOM.createRoot(document.getElementById("root")!).render(
      <React.StrictMode>
        <App />
      </React.StrictMode>
    );
    revealWindowAfterFirstPaint();
  } catch (err) {
    console.error("Failed to bootstrap GitSangam:", err);
    showWindowOnce();
  }
}

void bootstrap();
