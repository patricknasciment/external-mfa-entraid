import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { InferenceSession, Tensor } from "onnxruntime-common";
import models from "./liveness-models.json" with { type: "json" };
import faceModel from "./face-model.json" with { type: "json" };

// A distribuição Node 1.20.1 usa os tipos do pacote comum para sua API.
const ort: typeof import("onnxruntime-common") = createRequire(import.meta.url)("onnxruntime-node");

export const frameSize = 320;
const cropSize = 80;
const pixels = frameSize * frameSize;
export const frameBytes = pixels * 4;

interface FaceBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Face extends FaceBounds {
  score: number;
  landmarks: number[];
}

type FrameResult = "live" | "spoof" | "no-face" | "multiple-faces" | "position" | "uncertain";
type PresentationAnalysis = { result: "no-face" | "multiple-faces" }
  | { result: "live" | "spoof" | "position" | "uncertain"; face: Face };
type FrameAnalysis = { result: FrameResult; faceBounds?: FaceBounds };
export const embeddingSize = 128;
export type FaceAnalysis = FrameAnalysis & (
  { result: Exclude<FrameResult, "live"> } | { result: "live"; embedding: Float32Array }
);

function previewBounds({ x, y, width, height }: Face): FaceBounds {
  return { x: x / frameSize, y: y / frameSize, width: width / frameSize, height: height / frameSize };
}

function tensorData(result: InferenceSession.ReturnType, name: string, length: number): Float32Array {
  const data = result[name]?.data;
  if (!(data instanceof Float32Array) || data.length !== length) throw new Error("Saída ONNX inesperada");
  return data;
}

function overlap(a: Face, b: Face) {
  const width = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const height = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  const intersection = width * height;
  return intersection / (a.width * a.height + b.width * b.height - intersection);
}

// YuNet fornece os centros e tamanhos por célula e por nível da pirâmide.
function decodeFaces(output: InferenceSession.ReturnType) {
  const candidates: Face[] = [];
  const clampScore = (score: number) => Math.min(1, Math.max(0, score));
  for (const stride of [8, 16, 32]) {
    const grid = frameSize / stride;
    const length = grid * grid;
    const classes = tensorData(output, `cls_${stride}`, length);
    const objects = tensorData(output, `obj_${stride}`, length);
    const boxes = tensorData(output, `bbox_${stride}`, length * 4);
    const points = tensorData(output, `kps_${stride}`, length * 10);
    for (let index = 0; index < length; index++) {
      const score = Math.sqrt(clampScore(classes[index]) * clampScore(objects[index]));
      if (!(score >= 0.8)) continue;
      const offset = 4 * index;
      const width = Math.exp(boxes[offset + 2]) * stride;
      const height = Math.exp(boxes[offset + 3]) * stride;
      const x = (index % grid + boxes[offset]) * stride - width / 2;
      const y = (Math.floor(index / grid) + boxes[offset + 1]) * stride - height / 2;
      if ([width, height, x, y].every(Number.isFinite) && width > 0 && height > 0) {
        const landmarks = Array.from({ length: 10 }, (_, point) =>
          (points[index * 10 + point] + (point % 2 === 0 ? index % grid : Math.floor(index / grid))) * stride);
        if (landmarks.every(Number.isFinite)) candidates.push({ x, y, width, height, score, landmarks });
      }
    }
  }

  const faces: Face[] = [];
  for (const candidate of candidates.sort((a, b) => b.score - a.score)) {
    if (faces.every(face => overlap(face, candidate) <= 0.3)) faces.push(candidate);
    if (faces.length === 2) break;
  }
  return faces;
}

function detectorInput(frame: Uint8Array) {
  const bgr = new Float32Array(pixels * 3);
  for (let index = 0; index < pixels; index++) {
    bgr[index] = frame[index * 4 + 2];
    bgr[index + pixels] = frame[index * 4 + 1];
    bgr[index + pixels * 2] = frame[index * 4];
  }
  return new ort.Tensor("float32", bgr, [1, 3, frameSize, frameSize]);
}

function spoofInput(frame: Uint8Array, face: Face, requestedScale: number) {
  const scale = Math.min(requestedScale, (frameSize - 1) / face.width, (frameSize - 1) / face.height);
  const width = face.width * scale;
  const height = face.height * scale;
  const left = Math.floor(Math.max(0, Math.min(face.x + (face.width - width) / 2, frameSize - 1 - width)));
  const top = Math.floor(Math.max(0, Math.min(face.y + (face.height - height) / 2, frameSize - 1 - height)));
  const cropWidth = Math.floor(width) + 1;
  const cropHeight = Math.floor(height) + 1;
  const bgr = new Float32Array(cropSize * cropSize * 3);
  // Os pesos exportados pelo DeepFace recebem NHWC, BGR, em [0, 255].
  for (let row = 0; row < cropSize; row++) {
    const y = Math.max(0, Math.min(cropHeight - 1, (row + 0.5) * cropHeight / cropSize - 0.5));
    const y0 = Math.floor(y);
    const y1 = Math.min(y0 + 1, cropHeight - 1);
    for (let column = 0; column < cropSize; column++) {
      const x = Math.max(0, Math.min(cropWidth - 1, (column + 0.5) * cropWidth / cropSize - 0.5));
      const x0 = Math.floor(x);
      const x1 = Math.min(x0 + 1, cropWidth - 1);
      for (let channel = 0; channel < 3; channel++) {
        const pixel = (dy: number, dx: number) => frame[((top + dy) * frameSize + left + dx) * 4 + 2 - channel];
        const first = pixel(y0, x0) * (1 - (x - x0)) + pixel(y0, x1) * (x - x0);
        const second = pixel(y1, x0) * (1 - (x - x0)) + pixel(y1, x1) * (x - x0);
        bgr[(row * cropSize + column) * 3 + channel] = Math.round(first * (1 - (y - y0)) + second * (y - y0));
      }
    }
  }
  return new ort.Tensor("float32", bgr, [1, cropSize, cropSize, 3]);
}

async function createSession(model: typeof models[number], directory: string) {
  const bytes = await readFile(join(directory, model.name)).catch(() => {
    throw new Error(`Modelo ausente: ${model.name}. Execute npm run setup:liveness.`);
  });
  const checksum = createHash("sha256").update(bytes).digest("hex");
  if (checksum !== model.sha256) throw new Error(`SHA-256 inesperado para ${model.name}.`);
  return ort.InferenceSession.create(bytes, { executionProviders: ["cpu"], intraOpNumThreads: 2, logSeverityLevel: 3 });
}

async function detect(detector: InferenceSession, frame: Uint8Array) {
  const output = await detector.run({ [detector.inputNames[0]]: detectorInput(frame) });
  return decodeFaces(output);
}

async function classify(model: InferenceSession, tensor: Tensor) {
  const output = await model.run({ [model.inputNames[0]]: tensor });
  const values = tensorData(output, model.outputNames[0], 3);
  const sum = values[0] + values[1] + values[2];
  if (!values.every(value => Number.isFinite(value) && value >= 0 && value <= 1) || Math.abs(sum - 1) > 0.01) {
    throw new Error("Probabilidades ONNX inválidas");
  }
  return values;
}

async function createPresentationAnalyzer(directory: string) {
  const [detector, first, second] = await Promise.all(models.map(model => createSession(model, directory)));
  // Confirma o contrato dos modelos antes de pedir acesso à câmera.
  await detect(detector, new Uint8Array(frameBytes));
  const blank = new ort.Tensor("float32", new Float32Array(cropSize * cropSize * 3), [1, cropSize, cropSize, 3]);
  await classify(first, blank);
  await classify(second, blank);

  return async (frame: Uint8Array): Promise<PresentationAnalysis> => {
    if (frame.length !== frameBytes) throw new Error("Tamanho de quadro inválido");
    const faces = await detect(detector, frame);
    if (faces.length === 0) return { result: "no-face" };
    if (faces.length > 1) return { result: "multiple-faces" };
    const [face] = faces;
    if (face.width < 65 || face.height < 65 || face.x < 3 || face.y < 3
      || face.x + face.width > frameSize - 3 || face.y + face.height > frameSize - 3) {
      return { result: "position", face };
    }
    const a = await classify(first, spoofInput(frame, face, 2.7));
    const b = await classify(second, spoofInput(frame, face, 4));
    const live = (a[1] + b[1]) / 2;
    if (live >= 0.75) return { result: "live", face };
    if (live <= 0.25) return { result: "spoof", face };
    return { result: "uncertain", face };
  };
}

export async function createLiveness(directory = ".local/liveness-models") {
  const inspect = await createPresentationAnalyzer(directory);
  return async (frame: Uint8Array): Promise<FrameAnalysis> => {
    const inspected = await inspect(frame);
    return "face" in inspected
      ? { result: inspected.result, faceBounds: previewBounds(inspected.face) }
      : inspected;
  };
}

// Pontos canônicos de alinhamento do FaceRecognizerSF do OpenCV.
const canonical = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366],
  [41.5493, 92.3655], [70.7299, 92.2041]];
const alignedSize = 112;
const alignedPixels = alignedSize * alignedSize;

function alignedFace(frame: Uint8Array, points: number[]) {
  const srcX = (points[0] + points[2] + points[4] + points[6] + points[8]) / 5;
  const srcY = (points[1] + points[3] + points[5] + points[7] + points[9]) / 5;
  const dstX = canonical.reduce((sum, [x]) => sum + x, 0) / 5;
  const dstY = canonical.reduce((sum, [, y]) => sum + y, 0) / 5;
  let real = 0;
  let imaginary = 0;
  let variance = 0;
  for (const [index, [x, y]] of canonical.entries()) {
    const dx = points[index * 2] - srcX;
    const dy = points[index * 2 + 1] - srcY;
    real += dx * (x - dstX) + dy * (y - dstY);
    imaginary += dx * (y - dstY) - dy * (x - dstX);
    variance += dx * dx + dy * dy;
  }
  const norm = real * real + imaginary * imaginary;
  if (variance < 1 || norm < 1) return undefined;
  const a = real * variance / norm;
  const b = imaginary * variance / norm;
  const rgb = new Float32Array(alignedPixels * 3);
  function pixel(y: number, x: number, channel: number) {
    return x >= 0 && x < frameSize && y >= 0 && y < frameSize ? frame[(y * frameSize + x) * 4 + channel] : 0;
  }
  for (let row = 0; row < alignedSize; row++) {
    for (let column = 0; column < alignedSize; column++) {
      const x = srcX + a * (column - dstX) + b * (row - dstY);
      const y = srcY - b * (column - dstX) + a * (row - dstY);
      const x0 = Math.floor(x);
      const y0 = Math.floor(y);
      const fx = x - x0;
      const fy = y - y0;
      for (let channel = 0; channel < 3; channel++) {
        const top = pixel(y0, x0, channel) * (1 - fx) + pixel(y0, x0 + 1, channel) * fx;
        const bottom = pixel(y0 + 1, x0, channel) * (1 - fx) + pixel(y0 + 1, x0 + 1, channel) * fx;
        rgb[channel * alignedPixels + row * alignedSize + column] = Math.round(top * (1 - fy) + bottom * fy);
      }
    }
  }
  return new ort.Tensor("float32", rgb, [1, 3, alignedSize, alignedSize]);
}

export function normalizedEmbedding(vector: Float32Array) {
  const norm = Math.hypot(...vector);
  if (vector.length !== embeddingSize || !Number.isFinite(norm) || norm < 1e-6) {
    throw new Error("Referência facial inválida");
  }
  return vector.map(value => value / norm);
}

export async function createFaceAnalyzer(directory = ".local/liveness-models") {
  const [inspect, recognizer] = await Promise.all([
    createPresentationAnalyzer(directory), createSession(faceModel, directory),
  ]);
  async function embed(input: Tensor) {
    const outputs = await recognizer.run({ [recognizer.inputNames[0]]: input });
    return normalizedEmbedding(tensorData(outputs, recognizer.outputNames[0], embeddingSize));
  }
  await embed(new ort.Tensor("float32", new Float32Array(alignedPixels * 3), [1, 3, alignedSize, alignedSize]));
  return async (frame: Uint8Array): Promise<FaceAnalysis> => {
    const inspected = await inspect(frame);
    if (!("face" in inspected)) return inspected;
    const faceBounds = previewBounds(inspected.face);
    if (inspected.result !== "live") return { result: inspected.result, faceBounds };
    const input = alignedFace(frame, inspected.face.landmarks);
    if (!input) return { result: "position", faceBounds };
    return { result: "live", faceBounds, embedding: await embed(input) };
  };
}
