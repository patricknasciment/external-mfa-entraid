import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { embeddingSize, normalizedEmbedding } from "./liveness.ts";
import type { FaceAnalysis } from "./liveness.ts";

const vectorBytes = embeddingSize * 4;
const similarityThreshold = 0.45;

function similarity(a: Float32Array, b: Float32Array) {
  return a.reduce((sum, value, index) => sum + value * b[index], 0);
}

export function openFaceStore(path = ".local/faces.sqlite", key = readFileSync(".local/face-store.key")) {
  if (key.length !== 32) throw new Error("Chave da base facial inválida.");
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=2000;
    CREATE TABLE IF NOT EXISTS face_templates (
      account TEXT PRIMARY KEY, protected_template BLOB NOT NULL
    ) STRICT;`);
  const find = db.prepare("SELECT protected_template FROM face_templates WHERE account = ?");
  const insert = db.prepare("INSERT INTO face_templates VALUES (?, ?) ON CONFLICT(account) DO NOTHING");

  function store(account: string, vector: Float32Array) {
    const bytes = Buffer.alloc(vectorBytes);
    vector.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(account));
    try {
      const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
      insert.run(account, Buffer.concat([iv, cipher.getAuthTag(), ciphertext]));
    } finally {
      bytes.fill(0);
    }
  }

  return {
    exists(account: string) {
      return Boolean(find.get(account));
    },
    verifyOrEnroll(account: string, samples: Float32Array[]) {
      if (samples.length !== 3) throw new Error("Coleta facial incompleta");
      if (!samples.every((a, index) => samples.slice(index + 1).every(b => similarity(a, b) >= similarityThreshold))) {
        return false;
      }
      if (!find.get(account)) {
        const average = samples[0].map((_, index) => samples[0][index] + samples[1][index] + samples[2][index]);
        store(account, normalizedEmbedding(average));
      }
      // Mesmo com dois cadastros concorrentes, a primeira gravação vence e todos comparam com ela.
      const entry = find.get(account)?.protected_template;
      if (!(entry instanceof Uint8Array) || entry.length !== vectorBytes + 28) throw new Error("Base facial inválida");
      const decipher = createDecipheriv("aes-256-gcm", key, entry.subarray(0, 12));
      decipher.setAAD(Buffer.from(account));
      decipher.setAuthTag(entry.subarray(12, 28));
      const bytes = Buffer.concat([decipher.update(entry.subarray(28)), decipher.final()]);
      const vector = new Float32Array(embeddingSize);
      try {
        for (let index = 0; index < vector.length; index++) vector[index] = bytes.readFloatLE(index * 4);
        return samples.every(sample => similarity(vector, sample) >= similarityThreshold);
      } finally {
        bytes.fill(0);
        vector.fill(0);
      }
    },
    close() {
      db.close();
    },
  };
}

export class FaceAttempt {
  private samples: Float32Array[] = [];
  private spoofFrames = 0;
  private count = 0;
  outcome: "verified" | "denied" | "expired" | undefined;

  resetSamples() {
    for (const sample of this.samples) sample.fill(0);
    this.samples = [];
  }

  observe(observation: FaceAnalysis, verify: (samples: Float32Array[]) => boolean) {
    this.count += 1;
    if (observation.result === "live") this.samples.push(observation.embedding);
    else this.resetSamples();
    this.spoofFrames = observation.result === "spoof" ? this.spoofFrames + 1 : 0;
    if (this.samples.length === 3) {
      try {
        this.outcome = verify(this.samples) ? "verified" : "denied";
      } finally {
        this.resetSamples();
      }
      return "finished";
    }
    if (this.spoofFrames >= 3 || this.count >= 40) {
      this.outcome = "denied";
      this.resetSamples();
      return "finished";
    }
    return observation.result;
  }
}
