// Shared launcher for the browser checks. They only run against a local server (default: the production build started
// with `bun run start` on port 5192; the sample-workspace checks need a build with VITE_DEMO=1, see package.json).
const { chromium } = require("playwright");
const fs = require("node:fs");
const path = require("node:path");
const url = (process.env.SITE_URL || "http://127.0.0.1:5192").replace(/\/$/, "");
const target = new URL(url);
if (!["127.0.0.1", "localhost", "[::1]"].includes(target.hostname))
  throw Error("Run this test suite against a local server.");
const installed = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "/usr/bin/google-chrome",
].find((p) => fs.existsSync(p));
const launch = () =>
  chromium.launch({ executablePath: process.env.CHROME_PATH || installed, headless: true });
fs.mkdirSync(path.join(__dirname, "results"), { recursive: true });
module.exports = { launch, url };
