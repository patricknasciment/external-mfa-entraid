const video = document.getElementById("camera");
const faceOutline = document.getElementById("face-outline");
const placeholder = document.getElementById("placeholder");
const status = document.getElementById("status");
const start = document.getElementById("start");
const stop = document.getElementById("stop");
const faceFlow = document.getElementById("face-flow");
const finish = document.getElementById("face-complete");
const frameSize = 320;
const canvas = document.createElement("canvas");
canvas.width = frameSize;
canvas.height = frameSize;
const context = canvas.getContext("2d", { willReadFrequently: true });

const guidance = {
  "no-face": "Centralize o rosto e olhe para a câmera.",
  "multiple-faces": "Deixe apenas um rosto no quadro.",
  position: "Aproxime-se um pouco e mantenha o rosto inteiro no quadro.",
  uncertain: "O resultado foi inconclusivo. Ajuste a iluminação e tente de novo.",
};

let current;
let outlineTimeout;

function hideFaceOutline() {
  clearTimeout(outlineTimeout);
  faceOutline.hidden = true;
}

function showFaceOutline({ x, y, width, height }) {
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
  video.srcObject?.getTracks().forEach(track => track.stop());
  video.srcObject = null;
  video.hidden = true;
  placeholder.hidden = false;
  context?.clearRect(0, 0, frameSize, frameSize);
}

function show(message) {
  status.textContent = message;
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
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

async function analyzeFrame(signal) {
  const side = Math.min(video.videoWidth, video.videoHeight);
  if (!side || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return { result: "no-face" };
  context.drawImage(video, (video.videoWidth - side) / 2, (video.videoHeight - side) / 2,
    side, side, 0, 0, frameSize, frameSize);
  const pixels = context.getImageData(0, 0, frameSize, frameSize).data;
  const headers = { "Content-Type": "application/octet-stream" };
  if (faceFlow) headers["X-Camera-CSRF"] = faceFlow.elements.namedItem("csrf").value;
  const response = await fetch(faceFlow ? "/challenge/frame" : "/analisar", {
    method: "POST",
    headers,
    body: pixels,
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
  if (!response.ok) throw new Error("Falha de análise");
  return response.json();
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
    let lastGuidance = guidance.uncertain;
    let lastFrameTime = -1;
    const deadline = performance.now() + (faceFlow ? 25000 : 12000);
    while (performance.now() < deadline) {
      await wait(300, signal);
      if (video.currentTime === lastFrameTime) continue;
      lastFrameTime = video.currentTime;
      const { result, faceBounds } = await analyzeFrame(signal);
      if (faceBounds) showFaceOutline(faceBounds);
      else if (result !== "waiting") hideFaceOutline();
      if (faceFlow) {
        if (result === "finished") {
          show("Enviando o resultado ao solicitante.");
          faceFlow.requestSubmit(finish);
          return;
        }
        if (Object.hasOwn(guidance, result)) lastGuidance = guidance[result];
        show(guidance[result] ?? "Analisando. Mantenha o rosto centralizado.");
        continue;
      }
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
      if (Object.hasOwn(guidance, result)) lastGuidance = guidance[result];
      show(guidance[result] ?? "Analisando. Mantenha o rosto centralizado.");
    }
    show(lastGuidance);
  } catch (error) {
    if (signal.aborted) show("Teste cancelado.");
    else if (error.name === "NotAllowedError") show("Autorize a câmera no navegador e tente de novo.");
    else if (error.name === "NotFoundError") show("Nenhuma webcam foi encontrada.");
    else if (error.name === "NotReadableError") show("Feche outros aplicativos que estejam usando a webcam.");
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
