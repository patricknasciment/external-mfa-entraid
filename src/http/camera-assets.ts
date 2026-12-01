import { fileURLToPath } from "node:url";
import type { Express } from "express";

export function registerCameraCode(app: Express, prefix: "" | "/camera") {
  for (const asset of ["liveness.js", "protocol.js"]) {
    const file = fileURLToPath(new URL("../../dist/browser/" + asset, import.meta.url));
    app.get(prefix + "/" + asset, (_req, res) => res.sendFile(file, { cacheControl: false }));
  }
}
