import { frameSize, parseCameraObservation } from "./protocol.ts";
import type { CameraObservation, FaceBounds } from "./protocol.ts";

function element<T extends HTMLElement>(id: string, type: new () => T): T {
  const node = document.getElementById(id);
  if (!(node instanceof type)) throw new Error("Elemento da câmera indisponível: " + id);
  return node;
}

const video = element("camera", HTMLVideoElement);
const faceOutline = element("face-outline", HTMLElement);
const placeholder = element("placeholder", HTMLElement);
const status = element("status", HTMLElement);
const start = element("start", HTMLButtonElement);
const stop = element("stop", HTMLButtonElement);
const form = document.getElementById("face-flow");
const faceFlow = form instanceof HTMLFormElement
  ? { form, csrf: element("camera-csrf", HTMLInputElement), finish: element("face-complete", HTMLButtonElement) }
  : undefined;
const canvas = document.createElement("canvas");
canvas.width = frameSize;
canvas.height = frameSize;
const context = canvas.getContext("2d", { willReadFrequently: true });

const defaultGuidance = "O resultado foi inconclusivo. Ajuste a iluminação e tente de novo.";
const guidance: Partial<Record<CameraObservation["result"], string>> = {
  "no-face": "Centralize o rosto e olhe para a câmera.",
  "multiple-faces": "Deixe apenas um rosto no quadro.",
  position: "Aproxime-se um pouco e mantenha o rosto inteiro no quadro.",
  uncertain: defaultGuidance,
};

let current: AbortController | undefined;
let outlineTimeout: ReturnType<typeof setTimeout> | undefined;

function hideFaceOutline() {
  clearTimeout(outlineTimeout);
  faceOutline.hidden = true;
}

function showFaceOutline({ x, y, width, height }: FaceBounds) {
  // O detector mede o recorte quadrado antes de o vídeo ser espelhado.
  faceOutline.style.left = `${(1 - x - width) * 100}%`;
  faceOutline.style.top = `${y * 100}%`;
  faceOutline.style.width = `${width * 100}%`;
  faceOutline.style.height = `${height * 100}%`;
  faceOutline.hidden = false;
  clearTimeout(outlineTimeout);
  outlineTimeout = setTimeout(hideFaceOutline, 1000);
}

function stopCamera() {
  hideFaceOutline();
  if (video.srcObject && "getTracks" in video.srcObject) video.srcObject.getTracks().forEach(track => track.stop());
  video.srcObject = null;
  video.hidden = true;
  placeholder.hidden = false;
  context?.clearRect(0, 0, frameSize, frameSize);
}

function show(message: string) {
  status.textContent = message;
}

function wait(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

async function analyzeFrame(context: CanvasRenderingContext2D, signal: AbortSignal): Promise<CameraObservation> {
  const side = Math.min(video.videoWidth, video.videoHeight);
  if (!side || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return { result: "no-face" };
  context.drawImage(video, (video.videoWidth - side) / 2, (video.videoHeight - side) / 2,
    side, side, 0, 0, frameSize, frameSize);
  const pixels = context.getImageData(0, 0, frameSize, frameSize).data;
  const headers = new Headers({ "Content-Type": "application/octet-stream" });
  if (faceFlow) headers.set("X-Camera-CSRF", faceFlow.csrf.value);
  const response = await fetch(faceFlow ? "/challenge/frame" : "/analisar", {
    method: "POST",
    headers,
    body: pixels,
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
  if (!response.ok) throw new Error("Falha de análise");
  const observation: unknown = await response.json();
  return parseCameraObservation(observation);
}

start.addEventListener("click", async () => {
  if (current) return;
  if (!navigator.mediaDevices?.getUserMedia || !context) {
    show(faceFlow ? "Abra a página segura do provedor no Chrome ou Edge para usar a câmera."
      : "Abra esta página em 127.0.0.1 no Chrome ou no Edge para usar a câmera.");
    return;
  }

  const controller = new AbortController();
  const { signal } = controller;
  current = controller;
  start.disabled = true;
  stop.hidden = false;
  show("Aguardando a câmera.");
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" },
    });
    if (signal.aborted) {
      stream.getTracks().forEach(track => track.stop());
      signal.throwIfAborted();
    }
    video.srcObject = stream;
    video.hidden = false;
    placeholder.hidden = true;
    await video.play();
    show("Analisando. Mantenha o rosto centralizado.");

    let live = 0;
    let rejected = 0;
    let lastGuidance = defaultGuidance;
    let lastFrameTime = -1;
    const deadline = performance.now() + (faceFlow ? 25000 : 12000);
    while (performance.now() < deadline) {
      await wait(300, signal);
      if (video.currentTime === lastFrameTime) continue;
      lastFrameTime = video.currentTime;
      const { result, faceBounds } = await analyzeFrame(context, signal);
      const message = guidance[result];
      if (faceBounds) showFaceOutline(faceBounds);
      else if (result !== "waiting") hideFaceOutline();
      if (faceFlow && result === "finished") {
        show("Enviando o resultado ao solicitante.");
        faceFlow.form.requestSubmit(faceFlow.finish);
        return;
      }
      if (!faceFlow) {
        live = result === "live" ? live + 1 : 0;
        rejected = result === "spoof" ? rejected + 1 : 0;
        if (live >= 3) {
          show("Prova de vida confirmada no teste local.");
          return;
        }
        if (rejected >= 3) {
          show("Prova de vida recusada. Tente com a câmera apontada diretamente para o rosto.");
          return;
        }
      }
      if (message) lastGuidance = message;
      show(message ?? "Analisando. Mantenha o rosto centralizado.");
    }
    show(lastGuidance);
  } catch (error) {
    const name = error instanceof Error || error instanceof DOMException ? error.name : undefined;
    if (signal.aborted) show("Teste cancelado.");
    else if (name === "NotAllowedError") show("Autorize a câmera no navegador e tente de novo.");
    else if (name === "NotFoundError") show("Nenhuma webcam foi encontrada.");
    else if (name === "NotReadableError") show("Feche outros aplicativos que estejam usando a webcam.");
    else show("Falha na análise. Confira se o servidor local está em execução.");
  } finally {
    stopCamera();
    stop.hidden = !faceFlow;
    start.disabled = false;
    current = undefined;
  }
});

stop.addEventListener("click", () => {
  current?.abort();
  stopCamera();
  show("Teste cancelado.");
});

window.addEventListener("pagehide", () => {
  current?.abort();
  stopCamera();
});
