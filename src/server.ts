import { readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createApp } from "./app.ts";
import { readConfig } from "./config.ts";

try {
  const config = readConfig(process.env);
  const app = await createApp(config);
  const server = config.mode === "simulation"
    ? createHttpsServer({ key: readFileSync(config.tlsKey), cert: readFileSync(config.tlsCert) }, app)
    : createHttpServer(app);
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.on("error", () => {
    console.error("Falha ao escutar na porta configurada. Confira PORT.");
    process.exitCode = 1;
  });
  server.listen(config.port, "127.0.0.1", () => {
    console.log(`Modo ${config.mode} disponível em ${config.issuer}.`);
  });
} catch {
  console.error("Falha ao iniciar. Confira o .env, os certificados e o material gerado por npm run setup.");
  process.exitCode = 1;
}
