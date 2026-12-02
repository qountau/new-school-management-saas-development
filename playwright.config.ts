import {defineConfig,devices} from "@playwright/test";
export default defineConfig({
 testDir:"./tests/e2e",fullyParallel:false,retries:0,workers:1,timeout:60_000,
 globalSetup:"./tests/e2e/global-setup.mts",globalTeardown:"./tests/e2e/global-teardown.mts",
 use:{baseURL:"http://127.0.0.1:3100",trace:"retain-on-failure",screenshot:"only-on-failure"},
 projects:[{name:"chromium",use:{...devices["Desktop Chrome"]}}],
 webServer:{command:"npm run dev -- --hostname 0.0.0.0 --port 3100",url:"http://127.0.0.1:3100/login",reuseExistingServer:false,timeout:120_000},
 reporter:process.env.CI?[["github"],["json",{outputFile:"test-results/playwright-results.json"}]]:[["line"]],outputDir:"test-results/playwright",
});
