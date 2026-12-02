import {defineConfig,devices} from "@playwright/test";

const development=process.env.PLAYWRIGHT_SERVER_MODE==="development";
const serverCommand=development
 ? "npm run dev -- --hostname 0.0.0.0 --port 3100"
 : "npm run build && npm run start -- --hostname 0.0.0.0 --port 3100";

export default defineConfig({
 testDir:"./tests/e2e",fullyParallel:false,retries:0,workers:1,timeout:120_000,
 globalSetup:"./tests/e2e/global-setup.mts",globalTeardown:"./tests/e2e/global-teardown.mts",
 use:{baseURL:"http://127.0.0.1:3100",trace:"retain-on-failure",screenshot:"only-on-failure"},
 projects:[{name:"chromium",use:{...devices["Desktop Chrome"]}}],
 webServer:{command:serverCommand,url:"http://127.0.0.1:3100/login",reuseExistingServer:false,timeout:240_000},
 reporter:process.env.CI?[["github"],["json",{outputFile:"test-results/playwright-results.json"}]]:[["line"]],outputDir:"test-results/playwright",
});
