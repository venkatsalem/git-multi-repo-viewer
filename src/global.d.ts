/// <reference types="vite/client" />
import type { GitViewerApi } from "../shared/api";

declare global {
  interface Window {
    gitViewer: GitViewerApi;
  }
}

export {};
