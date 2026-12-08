/**
 * Emit the tail of a captured log as check-run annotations.
 *
 * WHY: the browser job runs a production server, and when a page crashes the server prints the
 * stack and a React `digest`. The browser test can only see "Something went wrong", and this
 * environment cannot download job logs (the results receiver answers EOF), so annotations are the
 * only channel that is actually readable.
 *
 * Usage: node scripts/ci-annotate-log.mjs <file> [label]
 * Credentials are redacted, the count is capped below GitHub's limit, and the exit status is
 * always 0 — this reports, it never decides.
 */
import { readFileSync } from "node:fs";

const [file, label = "server log"] = process.argv.slice(2);
if (!file) {
  console.error("usage: ci-annotate-log.mjs <file> [label]");
  process.exit(2);
}

let text;
try {
  text = readFileSync(file, "utf8");
} catch {
  process.stdout.write(`::error title=${label}::${file} was not written\n`);
  process.exit(0);
}

const redact = (line) =>
  line
    .replace(/postgres(?:ql)?:\/\/[^\s"'\\]+/gi, "postgres://<redacted>")
    .replace(/(secret|password|token|key|authorization)["']?\s*[=:]\s*\S+/gi, "$1=<redacted>")
    .replace(/\b[a-f0-9]{32,}\b/gi, "<redacted>");

const lines = text.split("\n").map((l) => l.replace(/\r/g, ""));

// Prefer the START of a message (the line ending in a colon or the ⨯ line) over its indented
// frames: "Error: Forbidden" is a hundred times more useful than the tenth stack frame.
const posts = [];
const errors = [];
const seenDigests = new Set();
lines.forEach((line, i) => {
  if (/⨯|^Error:|\bError:|\bTypeError\b|\bRangeError\b/.test(line)) {
    errors.push({ line, after: lines.slice(i + 1, i + 10) });
  } else if (/POST |GET |fetch failed/i.test(line)) {
    posts.push(line);
  }
});

const out = [];
for (const { line, after } of errors.slice(0, 3)) {
  out.push(line.trim().replace(/^[·.]+\s*/, ""));
  // The first frames identify WHERE the refusal was thrown; skip the rest.
  for (const frame of after.filter((a) => /^\s+at \S/.test(a)).slice(0, 2)) out.push(frame.trim());
  const digest = after.map((a) => /digest:\s*'?(\d+)'?/.exec(a)).find(Boolean);
  if (digest && !seenDigests.has(digest[1])) {
    seenDigests.add(digest[1]);
    out.push(`digest: ${digest[1]}`);
  }
}
for (const line of posts.slice(-6)) out.push(line.trim());

const chosen = out.length ? out : lines.slice(-6).map((l) => l.trim()).filter(Boolean);
for (const line of chosen.slice(0, 10)) {
  process.stdout.write(`::error title=${label}::${redact(line).replace(/::/g, ":")}\n`);
}
