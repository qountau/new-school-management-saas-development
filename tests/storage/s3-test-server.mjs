// Minimal in-memory S3-compatible HTTP server for integration tests.
// It supports only the signed operations ShuleDesk uses (PUT/HEAD/GET/DELETE).
// Keeping this tiny fixture in-repo avoids shipping the abandoned s3rver test
// dependency and its vulnerable XML/multipart parser tree.
import { createServer } from "node:http";

export function createS3TestServer({ port, bucket }) {
  const objects = new Map();
  let server;
  let deleteFailures = 0;

  const keyFrom = (url) => {
    const path = decodeURIComponent(new URL(url, `http://127.0.0.1:${port}`).pathname);
    const prefix = `/${bucket}/`;
    return path.startsWith(prefix) ? path.slice(prefix.length) : null;
  };

  return {
    failNextDelete(count=1){deleteFailures+=count;},
    resetDeleteFailures(){deleteFailures=0;},
    async run() {
      server = createServer((req, res) => {
        const key = keyFrom(req.url ?? "/");
        if (!key || key.includes("..")) { res.writeHead(404).end(); return; }

        if (req.method === "PUT") {
          const chunks = [];
          req.on("data", (chunk) => chunks.push(chunk));
          req.on("end", () => {
            const body = Buffer.concat(chunks);
            objects.set(key, {
              body,
              type: req.headers["content-type"] ?? "application/octet-stream",
            });
            res.writeHead(200, { etag: '"test-etag"' }).end();
          });
          return;
        }
        const object = objects.get(key);
        if (req.method === "DELETE") {
          if(deleteFailures>0){deleteFailures--;res.writeHead(503).end();return;}
          objects.delete(key);
          res.writeHead(204).end();
          return;
        }
        if (!object) { res.writeHead(404).end(); return; }
        if (req.method === "HEAD") {
          res.writeHead(200, {
            "content-length": String(object.body.length),
            "content-type": object.type,
            etag: '"test-etag"',
          }).end();
          return;
        }
        if (req.method === "GET") {
          res.writeHead(200, {
            "content-length": String(object.body.length),
            "content-type": object.type,
          }).end(object.body);
          return;
        }
        res.writeHead(405).end();
      });
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      });
    },
    async close() {
      if (server) await new Promise((resolve, reject) => server.close((e) => e ? reject(e) : resolve()));
    },
  };
}
