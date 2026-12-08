/**
 * Emit the tail of a captured log as check-run annotations.
 *
 * WHY: the browser job runs a production server, and when a page crashes the server prints the
 * stack and a `digest`. The browser test can only see "Something went wrong", and this
 * environment cannot download job logs (the results receiver answers EOF), so the digest is
 * unreachable through the normal channel. Annotations are reachable.
 *
 * Usage: node scripts/ci-annotate-log.mjs <file> [label]
 * Only error-shaped lines are emitted, credentials are redacted, and the total is capped well
 * below GitHub's 10-annotation limit.
 */
import { readFileSync } from "node:fs";

const [file, label = "server log"] = process.argv.slice(2);
if (!file) {
  console.error("usage: ci-annotate-log.mjs <file> [label]");
  process.exit(2);
}

let text = "";
try {
  text = readFileSync(file, "utf8");
} catch {
  process.stdout.write(`::error title=${label}::log file ${file} was not written\n`);
  process.exit(0);
}

const redact = (line) =>
  line
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "postgres://<redacted>")
    .replace(/(secret|password|token|key|authorization)\s*[=:]\s*\S+/gi, "$1=<redacted>")
    .replace(/\b[a-f0-9]{32,}\b/gi, "<redacted>")
    .slice(0, 400);

const interesting = text
  .split("\n")
  .map((l) => l.replace(/\r/g, "").trimEnd())
  .filter((l) => /error|Error|⨯|digest|at .*\.js|exception|unhandled|fail/i.test(l))
  .filter((l) => !/^(at |\s*at )/.test(l.trim()) || /digest/.test(l)) // keep stacks only when small
  .slice(-6);

if (!interesting.length) {
  process.stdout.write(`::error title=${label}::no error lines in the captured log\n`);
} else {
  for (const line of interesting) {
    process.stdout.write(`::error title=${label}::${redact(line).replace(/\n/g, " | ")}\n`);
  }
}
