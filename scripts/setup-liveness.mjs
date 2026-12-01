import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import models from "../src/liveness-models.json" with { type: "json" };
import faceModel from "../src/face-model.json" with { type: "json" };

const directory = ".local/liveness-models";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

async function prepare(model) {
  const filename = join(directory, model.name);
  const existing = await readFile(filename).catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing) {
    if (digest(existing) === model.sha256) return;
    throw new Error(`Arquivo local inválido: ${filename}. Confira o hash ou mova o arquivo antes de tentar de novo.`);
  }

  const response = await fetch(model.url, { signal: AbortSignal.timeout(60_000) }).catch(() => {
    throw new Error(`Falha de rede ao baixar ${model.name}. Consulte as URLs no README.`);
  });
  if (!response.ok) throw new Error(`Falha ao baixar ${model.name} (HTTP ${response.status}).`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (digest(bytes) !== model.sha256) throw new Error(`SHA-256 inesperado para ${model.name}.`);
  await writeFile(filename, bytes, { flag: "wx" });
}

try {
  await mkdir(directory, { recursive: true });
  for (const model of [...models, faceModel]) {
    await prepare(model);
    console.log(`Modelo verificado: ${model.name}`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
