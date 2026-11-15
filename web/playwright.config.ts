import { defineConfig } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const externalUrl = process.env.MUSICBOX_E2E_URL;
const pythonBin =
  process.platform === "win32"
    ? path.join(repoRoot, ".venv", "Scripts", "python.exe")
    : path.join(repoRoot, ".venv", "bin", "python");

export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  retries: 0,
  workers: 1,
  use: {
    baseURL: externalUrl || "http://127.0.0.1:41736",
    headless: process.env.MUSICBOX_HEADLESS !== "0",
    acceptDownloads: true,
    channel: process.env.MUSICBOX_BROWSER_CHANNEL || "msedge",
    launchOptions: {
      args: ["--autoplay-policy=no-user-gesture-required"],
    },
  },
  webServer: externalUrl
    ? undefined
    : {
        command: `"${pythonBin}" -m musicbox_web --host 127.0.0.1 --port 41736`,
        cwd: repoRoot,
        url: "http://127.0.0.1:41736/api/v1/health",
        reuseExistingServer: false,
        timeout: 30_000,
      },
});
