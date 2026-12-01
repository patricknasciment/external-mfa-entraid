export const frameSize = 320;
export const frameBytes = frameSize * frameSize * 4;

const livenessResults = ["live", "spoof", "no-face", "multiple-faces", "position", "uncertain"] as const;
const cameraResults = [...livenessResults, "waiting", "finished"] as const;

export interface FaceBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FrameAnalysis {
  result: typeof livenessResults[number];
  faceBounds?: FaceBounds;
}

export interface CameraObservation {
  result: typeof cameraResults[number];
  faceBounds?: FaceBounds;
}

function isFaceBounds(value: unknown): value is FaceBounds {
  return typeof value === "object" && value !== null
    && "x" in value && typeof value.x === "number" && Number.isFinite(value.x)
    && "y" in value && typeof value.y === "number" && Number.isFinite(value.y)
    && "width" in value && typeof value.width === "number" && Number.isFinite(value.width)
    && "height" in value && typeof value.height === "number" && Number.isFinite(value.height);
}

export function parseCameraObservation(body: unknown): CameraObservation {
  if (typeof body === "object" && body !== null && "result" in body) {
    const result = cameraResults.find(candidate => candidate === body.result);
    const faceBounds = "faceBounds" in body ? body.faceBounds : undefined;
    if (result && (faceBounds === undefined || isFaceBounds(faceBounds))) return { result, faceBounds };
  }
  throw new Error("Resposta de análise inválida");
}
