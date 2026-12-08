/**
 * Turn node:test TAP output into GitHub check-run annotations.
 *
 * WHY THIS EXISTS: the workflow's logs are not always reachable (the CLI returns EOF from the
 * results receiver), and the only durable channel out of a job is its annotations. A red job
 * that says "Process completed with exit code 1" costs a full investigation cycle; one that
 * names the failing test and prints its assertion message does not.
 *
 * Usage:  npm test 2>&1 | tee log | node scripts/ci-annotate-tests.mjs
 * Exit status is the input's, thanks to `set -o pipefail` in the workflow.
 */
import { createInterface } from "node:readline";

const LIMIT = 12; // enough to diagnose, few enough to stay readable
let failing = 0;
const reported = [];
let collecting = null;

const emit = (message) => {
  // A workflow command: GitHub turns this line into an annotation on the check run.
  // Newlines are escaped because an annotation is a single line.
  const one = message.replace(/\r/g, "").replace(/\n/g, " | ").slice(0, 900);
  process.stdout.write(`::error title=Test failed::${one}\n`);
};

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  process.stdout.write(`${line}\n`);
  const start = /^not ok \d+ - (.+?)(?: # .*)?$/.exec(line.trim());
  if (start) {
    failing += 1;
    collecting = { name: start[1], message: [] };
    reported.push(collecting);
    continue;
  }
  if (collecting) {
    // The TAP block's indented text under `error:` is where the real cause lives. Skip the YAML
    // block marker itself, and stop when the block's keys start.
    if (/^\s*(operator|stack|code|location|failureType|duration_ms|type):/.test(line)) {
      collecting = null;
    } else {
      const text = line.replace(/^\s+/, "").trim();
      if (text && text !== "|-" && text !== "---" && !/^(error|expected|actual):$/.test(text)) {
        collecting.message.push(text.replace(/^(error|expected|actual):\s*/, ""));
      }
    }
  }
}

for (const { name, message } of reported.slice(0, LIMIT)) {
  const detail = message.filter((m) => m && m !== "|-").slice(0, 3).join(" / ");
  emit(`${name}${detail ? ` — ${detail}` : ""}`);
}
// Say nothing at all when the suite passed: an annotation on a green run is a false alarm, and
// the exit status is what decides the job.
if (!failing && process.env.CI_ANNOTATE_ALWAYS === "1") {
  emit("no TAP failures were parsed (the step failed for another reason — see the step output)");
} else if (failing > LIMIT) {
  emit(`and ${failing - LIMIT} more failing tests`);
}
