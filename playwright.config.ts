import {defineConfig,devices} from "@playwright/test";

const development=process.env.PLAYWRIGHT_SERVER_MODE==="development";
const productionOrigin="https://127.0.0.1:3100";
const developmentOrigin="http://127.0.0.1:3100";
const baseURL=development?developmentOrigin:productionOrigin;
const serverCommand=development
 ? "npm run dev -- --hostname 127.0.0.1 --port 3100"
 : "node scripts/e2e-production-server.mjs";

export default defineConfig({
 testDir:"./tests/e2e",fullyParallel:false,retries:0,workers:1,timeout:120_000,globalTimeout:15*60_000,
 globalSetup:"./tests/e2e/global-setup.mts",globalTeardown:"./tests/e2e/global-teardown.mts",
 use:{baseURL,ignoreHTTPSErrors:!development,trace:"retain-on-failure",screenshot:"only-on-failure"},
 projects:[{name:"chromium",use:{...devices["Desktop Chrome"]}}],
 webServer:{command:serverCommand,url:`${baseURL}/login`,ignoreHTTPSErrors:!development,reuseExistingServer:false,timeout:240_000},
 reporter:process.env.CI?[["github"],["json",{outputFile:"test-results/playwright-results.json"}]]:[["line"]],outputDir:"test-results/playwright",
});
