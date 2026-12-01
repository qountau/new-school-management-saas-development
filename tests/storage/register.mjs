// Lets server-only modules load under plain Node for tests: Next normally swaps "server-only" for an empty module.
import Module from "node:module";
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === "server-only") return {};
  return load.call(this, request, ...rest);
};
