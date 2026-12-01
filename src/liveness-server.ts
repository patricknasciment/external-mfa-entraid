import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import express from "express";
import type { ErrorRequestHandler } from "express";
import { frameBytes } from "./camera/protocol.ts";
import { registerCameraCode } from "./http/camera-assets.ts";
import { createLiveness } from "./infrastructure/liveness.ts";

const host = "127.0.0.1";
const port = 3444;
const origin = `http://${host}:${port}`;

try {
  const analyze = await createLiveness();
  const app = express();
  app.disable("x-powered-by");
  const assets = fileURLToPath(new URL("../public/liveness/", import.meta.url));
  let analyzing = false;

  app.use((req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "same-origin",
      "Permissions-Policy": "camera=(self), microphone=()",
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    });
    if (req.get("host") !== `${host}:${port}` || req.get("x-forwarded-host") || req.get("x-forwarded-proto")) {
      res.sendStatus(421);
      return;
    }
    next();
  });

  app.post("/analisar",
    (req, res, next) => {
      if (req.get("origin") !== origin) return void res.sendStatus(403);
      if (!req.is("application/octet-stream")) return void res.sendStatus(415);
      next();
    },
    express.raw({ limit: frameBytes, inflate: false }),
    async (req, res) => {
      const frame = req.body;
      if (!Buffer.isBuffer(frame) || frame.length !== frameBytes) return void res.sendStatus(400);
      if (analyzing) {
        frame.fill(0);
        return void res.sendStatus(429);
      }
      analyzing = true;
      try {
        res.json(await analyze(frame));
      } catch {
        res.sendStatus(503);
      } finally {
        frame.fill(0);
        analyzing = false;
      }
    });

  app.get("/app.css", (_req, res) => {
    res.sendFile(fileURLToPath(new URL("../public/app.css", import.meta.url)), { cacheControl: false });
  });
  registerCameraCode(app, "");
  app.use(express.static(assets, { cacheControl: false, dotfiles: "ignore", etag: false }));
  const handleError: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    const status = (error as { status?: number } | null)?.status;
    res.sendStatus(status === 413 || status === 415 || status === 400 ? status : 500);
  };
  app.use(handleError);

  const server = createServer(app);
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  server.on("error", () => {
    console.error(`Não foi possível abrir a porta ${port}.`);
    process.exitCode = 1;
  });
  server.listen(port, host, () => console.log(`Prova de vida disponível em ${origin}.`));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Não foi possível carregar os modelos.");
  process.exitCode = 1;
}
