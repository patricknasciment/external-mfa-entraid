import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import express from "express";
import type { ErrorRequestHandler, Request, RequestHandler, Response } from "express";
import { parse as parseCookie } from "cookie";
import { errors, jwtVerify } from "jose";
import { discoveryPath } from "./config.ts";
import type { Config } from "./config.ts";
import { AttemptBudget, ExpiringStore, matches, opaqueId } from "./flows.ts";
import { FaceAttempt, openFaceStore } from "./face-store.ts";
import { createFaceAnalyzer, frameBytes } from "./liveness.ts";
import { challengePage, escapeHtml, page, postForm, providerHome } from "./html.ts";
import { createEntraVerifier, createSimulator, EntraUnavailable, field, loadSigner, OidcValidationError, parseAuthorization, simulatedClaims, UnsupportedFaceRequest } from "./oidc.ts";
import type { HintIdentity } from "./oidc.ts";

const challengeCookie = "__Host-mfa-challenge";
const requesterCookie = "__Host-mfa-requester";
const cookieOptions = { httpOnly: true, secure: true, sameSite: "lax", path: "/" } as const;
const callbackTtl = 5 * 60_000;

interface Challenge {
  csrf: string;
  subject: string;
  acr: string;
  nonce?: string;
  state?: string;
  deadline: number;
  face: FaceAttempt;
  lastFrame?: string;
  lastFrameAt?: number;
}

interface DemoRequest {
  csrf: string;
  scenario?: "normal" | "expiry";
  nonce?: string;
  state?: string;
  delivered: boolean;
}

function cookieId(req: Request, name: string) {
  const id = parseCookie(req.headers.cookie ?? "")[name];
  return typeof id === "string" && /^[\w-]{43}$/.test(id) ? id : undefined;
}

function invalid(res: Response, status = 400, diagnostic = "MFA-SESSAO") {
  page(res, "Solicitação indisponível",
    `<p>Inicie a autenticação novamente no aplicativo que fez a solicitação.</p><p>Referência do laboratório <code>${escapeHtml(diagnostic)}</code></p>`,
    { status });
}

const formOnly: RequestHandler = (req, res, next) => {
  if (!req.is("application/x-www-form-urlencoded")) return invalid(res, 415, "MFA-CONTENT-TYPE");
  next();
};

export async function createApp(config: Config) {
  const app = express();
  app.disable("x-powered-by");
  app.enable("case sensitive routing");
  app.enable("strict routing");
  const signer = loadSigner(config);
  const simulator = config.mode === "simulation" ? await createSimulator(config) : undefined;
  const verifyEntra = config.mode === "integration" ? createEntraVerifier(config) : undefined;
  const analyzeFace = await createFaceAnalyzer();
  const faces = openFaceStore();
  const account = config.mode === "integration" ? `${config.tenantId}:${config.userId}` : "simulation:demo";
  const authorizations = new AttemptBudget(120, 60_000);
  const frameBudget = new AttemptBudget(160, 60_000);
  let analyzing = false;
  const challenges = new ExpiringStore<Challenge>();
  const used = new ExpiringStore<true>();
  const demoRequests = new ExpiringStore<DemoRequest>();
  const parseForm = express.urlencoded({ extended: false, limit: "32kb", parameterLimit: 48, inflate: false });
  const expectedHost = new URL(config.issuer).host;
  const prune = setInterval(() => {
    challenges.sweep();
    used.sweep();
    demoRequests.sweep();
  }, 30_000);
  prune.unref();

  const sameOrigin: RequestHandler = (req, res, next) => {
    if (req.get("origin") !== config.issuer) return invalid(res, 403);
    next();
  };

  app.use((req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "same-origin",
    });
    if (req.get("host") !== expectedHost || (config.mode === "integration" && req.get("x-forwarded-proto") !== "https")) {
      return invalid(res, 421, "MFA-TUNEL");
    }
    if (config.mode === "integration") res.set("Strict-Transport-Security", "max-age=86400");
    next();
  });

  app.get("/app.css", (_req, res) => {
    res.sendFile(fileURLToPath(new URL("../public/app.css", import.meta.url)), { cacheControl: false });
  });
  for (const asset of ["liveness.css", "liveness.js", "logo.png"]) {
    app.get(`/camera/${asset}`, (_req, res) =>
      res.sendFile(fileURLToPath(new URL(`../public/liveness/${asset}`, import.meta.url)), { cacheControl: false }));
  }
  app.get(discoveryPath, (_req, res) => res.json({
    issuer: config.issuer,
    authorization_endpoint: config.authorization.href,
    jwks_uri: config.jwks.href,
    scopes_supported: ["openid"],
    response_types_supported: ["id_token"],
    response_modes_supported: ["form_post"],
    grant_types_supported: ["implicit"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["RS256"],
    claim_types_supported: ["normal"],
    claims_supported: ["iss", "aud", "sub", "exp", "iat", "nonce", "acr", "amr"],
  }));
  app.get(config.jwks.pathname, (_req, res) => res.json(signer.jwks));

  function noteReturn(res: Response, result: string) {
    if (config.mode !== "integration") return;
    res.once("finish", () => {
      try {
        writeFileSync(".local/entra-last-result.json", JSON.stringify({ result, time: new Date().toISOString() }), { mode: 0o600 });
      } catch {
        console.warn("Falha ao gravar o diagnóstico local do retorno ao Entra.");
      }
    });
  }

  function returnError(res: Response, error: "access_denied" | "temporarily_unavailable", state: string | undefined, diagnostic: string) {
    noteReturn(res, diagnostic);
    postForm(res, config.redirectUri, { error, ...(state === undefined ? {} : { state }) },
      "Encerrando autenticação", config.mode === "integration");
  }

  const allowStart: RequestHandler = (_req, res, next) => {
    if (!authorizations.take()) return invalid(res, 429, "MFA-LIMITE");
    next();
  };

  app.get(config.authorization.pathname, (_req, res) => {
    res.set("Allow", "POST");
    page(res, "Inicie pelo Microsoft Entra",
      "<p>O Entra envia o formulário de autenticação a este endereço. Volte ao Entra para começar uma nova tentativa.</p><p>Referência do laboratório <code>MFA-POST</code></p>",
      { status: 405 });
  });

  app.post(config.authorization.pathname, allowStart, formOnly, parseForm, async (req, res) => {
    let auth: ReturnType<typeof parseAuthorization>;
    let identity: HintIdentity;
    let scenario: DemoRequest["scenario"];
    let diagnostic = "MFA-FORMULARIO";
    try {
      auth = parseAuthorization(req.body, config);
      diagnostic = "MFA-HINT";
      if (simulator) {
        const demo = demoRequests.get(cookieId(req, requesterCookie));
        if (!auth.nonce || !auth.state || !demo || demo.delivered || demo.nonce !== auth.nonce || demo.state !== auth.state) {
          return invalid(res, 403);
        }
        identity = await simulator.verify(auth.hint, auth.nonce, auth.state);
        scenario = demo.scenario;
      } else {
        identity = await verifyEntra!(auth.hint);
      }
    } catch (error) {
      if (error instanceof EntraUnavailable || error instanceof errors.JWKSTimeout) {
        return page(res, "Conexão com o Entra indisponível",
          "<p>O provedor não conseguiu consultar a Microsoft para validar a solicitação. Verifique a saída HTTPS do computador que roda o provedor e inicie uma nova autenticação.</p>",
          { status: 503 });
      }
      if (error instanceof UnsupportedFaceRequest) {
        return page(res, "Verificação facial indisponível nesta entrada",
          "<p>Inicie uma nova entrada com senha como primeiro fator e selecione o provedor externo quando o Entra pedir MFA.</p>",
          { status: 400 });
      }
      if (error instanceof OidcValidationError) diagnostic = error.diagnostic;
      else if (error instanceof errors.JWTExpired) diagnostic = "MFA-HINT-VENCIDO";
      else if (error instanceof errors.JWTClaimValidationFailed) {
        if (error.claim === "iss") diagnostic = "MFA-HINT-EMISSOR";
        else if (error.claim === "aud") diagnostic = "MFA-HINT-AUDIENCIA";
        else if (error.claim === "nbf" && error.reason === "check_failed") diagnostic = "MFA-HINT-NBF";
        else if (["exp", "iat", "nbf"].includes(error.claim)) diagnostic = "MFA-HINT-DATAS";
        else diagnostic = "MFA-HINT-IDENTIDADE";
      } else if (error instanceof errors.JWKSNoMatchingKey) diagnostic = "MFA-HINT-CHAVE";
      else if (error instanceof errors.JWSSignatureVerificationFailed) diagnostic = "MFA-HINT-ASSINATURA";
      return invalid(res, 400, diagnostic);
    }

    const now = Date.now();
    const nonceKey = auth.nonce === undefined ? undefined : "nonce:" + auth.nonce;
    if (identity.expiresAt <= now) return invalid(res, 400, "MFA-HINT-VENCIDO");
    if (used.get(identity.replayKey) || used.get(nonceKey)) return invalid(res, 400, "MFA-REPETIDO");
    used.set(identity.replayKey, true, identity.expiresAt);
    if (nonceKey) used.set(nonceKey, true, Math.max(identity.expiresAt, now + callbackTtl));
    if (!identity.enrolled) return returnError(res, "access_denied", auth.state, "MFA-CONTA-FORA-DO-ESCOPO");

    const id = opaqueId();
    const challenge = {
      subject: identity.subject, csrf: opaqueId(), acr: auth.acr, state: auth.state, nonce: auth.nonce,
      deadline: now + (scenario === "expiry" ? 10_000 : 180_000), face: new FaceAttempt(),
    };
    const enrolled = faces.exists(account);
    challenges.get(cookieId(req, challengeCookie))?.face.resetSamples();
    challenges.delete(cookieId(req, challengeCookie));
    challenges.set(id, challenge, now + callbackTtl);
    res.cookie(challengeCookie, id, { ...cookieOptions, maxAge: callbackTtl });
    challengePage(res, { simulation: Boolean(simulator), csrf: challenge.csrf, enrolled });
  });

  app.post("/challenge/frame", sameOrigin, (req, res, next) => {
    if (!req.is("application/octet-stream")) return invalid(res, 415);
    const challenge = challenges.get(cookieId(req, challengeCookie));
    if (!challenge || !matches(req.get("x-camera-csrf"), challenge.csrf)) return invalid(res, 403);
    next();
  }, express.raw({ limit: frameBytes, inflate: false }), async (req, res) => {
    const frame = req.body;
    if (!Buffer.isBuffer(frame) || frame.length !== frameBytes) return invalid(res);
    const id = cookieId(req, challengeCookie);
    const challenge = challenges.get(id);
    if (!challenge || !matches(req.get("x-camera-csrf"), challenge.csrf)) {
      frame.fill(0);
      return invalid(res, 403);
    }
    try {
      const now = Date.now();
      if (challenge.face.outcome) return res.json({ result: "finished" });
      if (now >= challenge.deadline || !frameBudget.take()) {
        challenge.face.outcome = "expired";
        challenge.face.resetSamples();
        return res.json({ result: "finished" });
      }
      if (analyzing || now - (challenge.lastFrameAt ?? 0) < 120) return res.json({ result: "waiting" });
      const hash = createHash("sha256").update(frame).digest("base64url");
      if (hash === challenge.lastFrame) return res.json({ result: "waiting" });
      challenge.lastFrame = hash;
      challenge.lastFrameAt = now;
      analyzing = true;
      try {
        const observation = await analyzeFace(frame);
        if (challenges.get(id) !== challenge || Date.now() >= challenge.deadline || challenge.face.outcome) {
          if (observation.result === "live") observation.embedding.fill(0);
          challenge.face.outcome ??= "expired";
          challenge.face.resetSamples();
          return res.json({ result: "finished" });
        }
        const result = challenge.face.observe(observation, samples => faces.verifyOrEnroll(account, samples));
        return res.json({ result, faceBounds: observation.faceBounds });
      } catch {
        challenge.face.outcome = "expired";
        challenge.face.resetSamples();
        return res.json({ result: "finished" });
      } finally {
        analyzing = false;
      }
    } finally {
      frame.fill(0);
    }
  });

  app.post("/challenge", sameOrigin, formOnly, parseForm, async (req, res) => {
    const id = cookieId(req, challengeCookie);
    const challenge = challenges.get(id);
    if (!challenge || !matches(req.body?.csrf, challenge.csrf)) return invalid(res, 403);
    const action: unknown = req.body.action;
    if (action !== "complete" && action !== "cancel") return invalid(res);
    function close() {
      challenge!.face.resetSamples();
      challenges.delete(id);
      res.clearCookie(challengeCookie, cookieOptions);
    }
    if (Date.now() >= challenge.deadline || challenge.face.outcome === "expired") {
      close();
      return returnError(res, "temporarily_unavailable", challenge.state, "MFA-DESAFIO-INDISPONIVEL");
    }
    if (action === "cancel") {
      close();
      return returnError(res, "access_denied", challenge.state, "MFA-CANCELADO");
    }
    if (challenge.face.outcome !== "verified") {
      close();
      return returnError(res, "access_denied", challenge.state, "MFA-VERIFICACAO-FACIAL-RECUSADA");
    }

    // Consome o desafio antes da assinatura assíncrona.
    close();
    let token: string;
    try {
      token = await signer.issue(challenge.subject, challenge.acr, challenge.nonce);
    } catch {
      return returnError(res, "temporarily_unavailable", challenge.state, "MFA-ASSINATURA-INDISPONIVEL");
    }
    noteReturn(res, "MFA-ID-TOKEN-EMITIDO");
    postForm(res, config.redirectUri, {
      id_token: token, ...(challenge.state === undefined ? {} : { state: challenge.state }),
    }, "Concluindo autenticação", config.mode === "integration");
  });

  if (simulator) {
    const demoHome: RequestHandler = (req, res) => {
      if (!authorizations.take()) return invalid(res, 429);
      demoRequests.delete(cookieId(req, requesterCookie));
      const id = opaqueId();
      const csrf = opaqueId();
      demoRequests.set(id, { csrf, delivered: false }, Date.now() + callbackTtl + 30_000);
      res.cookie(requesterCookie, id, { ...cookieOptions, maxAge: callbackTtl + 30_000 });
      providerHome(res, csrf);
    };
    app.get("/", demoHome);
    app.get("/sim", demoHome);

    app.post("/sim/start", allowStart, sameOrigin, formOnly, parseForm, async (req, res) => {
      const id = cookieId(req, requesterCookie);
      const demo = demoRequests.get(id);
      if (!id || !demo || demo.state || !matches(req.body?.csrf, demo.csrf)) return invalid(res, 403);
      const scenario: unknown = req.body.scenario;
      if (scenario !== "normal" && scenario !== "expiry") return invalid(res);
      const state = opaqueId();
      const nonce = opaqueId();
      demoRequests.set(id, { ...demo, state, nonce, scenario }, Date.now() + callbackTtl);
      res.cookie(requesterCookie, id, { ...cookieOptions, maxAge: callbackTtl });
      const hint = await simulator.issue(nonce, state);
      postForm(res, config.authorization.href, {
        scope: "openid", response_type: "id_token", response_mode: "form_post",
        client_id: config.clientId, redirect_uri: config.redirectUri,
        nonce, state, id_token_hint: hint, claims: JSON.stringify(simulatedClaims),
      }, "Enviando solicitação simulada");
    });

    app.post("/sim/callback", sameOrigin, formOnly, parseForm, async (req, res) => {
      const id = cookieId(req, requesterCookie);
      const demo = demoRequests.get(id);
      if (!demo?.state || demo.delivered || !matches(req.body?.state, demo.state)) return invalid(res, 403);
      demo.delivered = true;
      res.clearCookie(requesterCookie, cookieOptions);
      try {
        const token = field(req.body, "id_token", 16_384, true);
        const error = field(req.body, "error", 64, true);
        if (token && error === undefined) {
          const { payload } = await jwtVerify(token, signer.verify, {
            algorithms: ["RS256"], issuer: config.issuer, audience: config.clientId, subject: simulator.subject,
            requiredClaims: ["iat", "exp", "nonce", "acr", "amr"],
          });
          if (payload.nonce !== demo.nonce || payload.acr !== simulatedClaims.id_token.acr.values[0]
            || !Array.isArray(payload.amr) || payload.amr.length !== 1 || payload.amr[0] !== "face") {
            return invalid(res);
          }
          return page(res, "Verificação concluída",
            '<p>O solicitante simulado validou a resposta assinada de verificação facial.</p><a href="/sim">Iniciar outro teste</a>');
        }
        if (!token && (error === "access_denied" || error === "temporarily_unavailable")) {
          const explanation = error === "access_denied"
            ? "A autenticação foi cancelada ou recusada."
            : "O desafio expirou ou o limite de tentativas por minuto foi atingido.";
          return page(res, "Autenticação encerrada", `<p>${explanation}</p><a href="/sim">Iniciar outro teste</a>`);
        }
      } catch {
        return invalid(res);
      }
      invalid(res);
    });
  } else {
    app.get("/", (_req, res) => providerHome(res));
  }

  app.use((_req, res) => invalid(res, 404, "MFA-ROTA"));
  const handleError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
    if (res.headersSent) return next(new Error("Resposta já enviada"));
    const status = (error as { status?: number } | null)?.status;
    return invalid(res, status === 413 || status === 415 || status === 400 ? status : 500,
      status === 413 ? "MFA-TAMANHO" : status === 415 || status === 400 ? "MFA-CORPO" : "MFA-INTERNO");
  };
  app.use(handleError);
  return app;
}
