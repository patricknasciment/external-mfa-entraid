import type { Response } from "express";
import { opaqueId } from "../flows.ts";

export function escapeHtml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

export function hidden(name: string, value: string) {
  return `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`;
}

interface PageOptions {
  status?: number;
  nonce?: string;
  external?: boolean;
  camera?: boolean;
  landing?: boolean;
  description?: string;
  context?: string;
}

export function page(res: Response, title: string, content: string, options: PageOptions = {}) {
  // O destino inicial vem da configuração. O retorno do Entra pode redirecionar ao app em outra origem HTTPS.
  const formAction = options.external ? "https:" : "'self'";
  const script = options.camera ? "'self'" : options.nonce ? `'nonce-${options.nonce}'` : "'none'";
  const cameraPolicy = options.camera ? " connect-src 'self'; media-src 'self' blob:;" : "";
  if (options.camera) res.set("Permissions-Policy", "camera=(self), microphone=()");
  res.set("Content-Security-Policy",
    `default-src 'none'; style-src 'self'; img-src 'self'; script-src ${script}; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none';${cameraPolicy}`);
  const layout = options.camera ? "camera-page" : options.landing ? "landing-page" : "message-page";
  res.status(options.status ?? 200).type("html").send(`<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} · Laboratório MFA</title>
  <link rel="icon" type="image/png" sizes="96x96" href="/camera/logo.png">
  <link rel="stylesheet" href="/app.css">
  ${options.camera ? '<link rel="stylesheet" href="/camera/liveness.css">\n  <script type="module" src="/camera/liveness.js"></script>' : ""}
</head>
<body>
  <header class="site-header">
    <div class="site-header-inner">
      <span class="brand"><img class="brand-mark" src="/camera/logo.png" width="40" height="40" alt="">Laboratório MFA</span>
      <span class="header-context">Microsoft Entra</span>
    </div>
  </header>
  <main class="page ${layout}">
    <div class="page-heading">
      ${options.context ? `<p class="eyebrow">${escapeHtml(options.context)}</p>` : ""}
      <h1>${escapeHtml(title)}</h1>
      ${options.description ? `<p class="lede">${escapeHtml(options.description)}</p>` : ""}
    </div>
    ${content}
  </main>
</body>
</html>`);
}

export function providerHome(res: Response, csrf?: string) {
  if (csrf !== undefined) {
    return page(res, "Teste a verificação facial", `
<section class="feature-panel" aria-labelledby="simulation-heading">
  <div class="feature-art" aria-hidden="true"><span class="scan-symbol"></span></div>
  <div class="feature-content">
    <h2 id="simulation-heading">Iniciar um teste</h2>
    <form method="post" action="/sim/start">
      ${hidden("csrf", csrf)}
      <label for="scenario">Cenário</label>
      <select id="scenario" name="scenario">
        <option value="normal">Usar a câmera</option>
        <option value="expiry">Expirar o desafio em 10 segundos</option>
      </select>
      <button type="submit">Iniciar simulação</button>
    </form>
    <p class="mode">O resultado do teste não valida a integração com seu tenant.</p>
  </div>
</section>`, {
      landing: true,
      context: "Simulação local",
      description: "Use sua câmera para cadastrar e verificar o rosto da conta de demonstração.",
    });
  }

  return page(res, "Verificação facial com o Microsoft Entra", `
<section class="feature-panel" aria-labelledby="flow-heading">
  <div class="feature-art" aria-hidden="true"><span class="scan-symbol"></span></div>
  <div class="feature-content">
    <h2 id="flow-heading">Como funciona</h2>
    <ol class="flow-steps">
      <li>Entre no Microsoft Entra</li>
      <li>Confirme seu rosto pela câmera</li>
      <li>Retorne ao aplicativo que solicitou a autenticação</li>
    </ol>
  </div>
</section>`, {
    landing: true,
    context: "Provedor externo de MFA",
    description: "Inicie a autenticação no Microsoft Entra para continuar pela câmera.",
  });
}

export function postForm(res: Response, target: string, values: Record<string, string>, title: string, external = false) {
  const nonce = opaqueId();
  // Envia apenas a origem pública ao Entra. O formulário não precisa suprimir o cabeçalho Origin.
  if (external) res.set("Referrer-Policy", "strict-origin");
  const fields = Object.entries(values).map(([name, value]) => hidden(name, value)).join("\n");
  page(res, title, `<p>O navegador enviará a resposta ao solicitante.</p>
<form id="retorno" method="post" action="${escapeHtml(target)}">
${fields}
<button type="submit">Continuar</button>
</form>
<script nonce="${nonce}">document.getElementById("retorno").submit()</script>`, { nonce, external });
}

export function challengePage(res: Response, data: { simulation: boolean; csrf: string; enrolled: boolean }) {
  const title = data.enrolled ? "Confirme seu rosto" : "Cadastre seu rosto";
  const instruction = data.enrolled
    ? "Vamos verificar a prova de vida e comparar seu rosto com o cadastro desta conta."
    : "Vamos verificar a prova de vida e guardar uma referência facial para esta conta.";
  page(res, title, `
<div class="camera-view">
  <div class="preview">
    <video id="camera" autoplay muted playsinline hidden aria-label="Prévia da câmera"></video>
    <div id="face-outline" aria-hidden="true" hidden></div>
    <div id="placeholder"><span class="scan-symbol" aria-hidden="true"></span><p>Câmera desligada</p></div>
  </div>
  <p class="note">Os quadros são enviados ao provedor para análise e descartados em seguida.</p>
</div>
<div class="camera-controls">
  <p class="hint">Centralize o rosto na câmera, com luz à sua frente.</p>
  <p id="status" role="status" aria-live="polite">A câmera liga quando você inicia a captura.</p>
  <form class="actions" id="face-flow" method="post" action="/challenge">
    <input type="hidden" id="camera-csrf" name="csrf" value="${escapeHtml(data.csrf)}">
    <button id="start" type="button">${data.enrolled ? "Verificar rosto" : "Cadastrar meu rosto"}</button>
    <button id="stop" type="submit" name="action" value="cancel" class="secondary">Cancelar</button>
    <button id="face-complete" type="submit" name="action" value="complete" hidden>Continuar</button>
  </form>
  ${data.simulation ? '<p class="mode">O cadastro neste teste é separado do cadastro no tenant.</p>' : ""}
</div>`, { camera: true, description: instruction, context: data.simulation ? "Simulação local" : "Verificação facial" });
}
