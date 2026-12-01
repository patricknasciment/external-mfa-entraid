export const embeddingSize = 128;

export function normalizedEmbedding(vector: Float32Array) {
  const norm = Math.hypot(...vector);
  if (vector.length !== embeddingSize || !Number.isFinite(norm) || norm < 1e-6) {
    throw new Error("Referência facial inválida");
  }
  return vector.map(value => value / norm);
}
