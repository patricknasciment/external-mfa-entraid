import { fileURLToPath } from "node:url";
import { writeFileSync } from "node:fs";
import express from "express";
import type { ErrorRequestHandler, Request, RequestHandler, Response } from "express";
import { parse as parseCookie } from "cookie";
import { errors, jwtVerify } from "jose";
import { discoveryPath } from "./config.ts";
import type { Config } from "./config.ts";
import { AttemptBudget, ExpiringStore, matches, opaqueId } from "./flows.ts";
import { callbackTtl, createFaceChallenges } from "./application/face-challenges.ts";
import { frameBytes } from "./camera/protocol.ts";
import { registerCameraCode } from "./http/camera-assets.ts";
import { openFaceStore } from "./infrastructure/face-store.ts";
import { createFaceAnalyzer } from "./infrastructure/liveness.ts";
import { challengePage, escapeHtml, page, postForm, providerHome } from "./http/html.ts";
import { createEntraVerifier, createSimulator, EntraUnavailable, field, loadSigner, OidcValidationError, parseAuthorization, simulatedClaims, UnsupportedFaceRequest } from "./oidc.ts";
import type { HintIdentity } from "./oidc.ts";

const challengeCookie = "__Host-mfa-challenge";
const requesterCookie = "__Host-mfa-requester";
const cookieOptions = { httpOnly: true, secure: true, sameSite: "lax", path: "/" } as const;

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
  const challenges = createFaceChallenges(analyzeFace, faces, account);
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
  registerCameraCode(app, "/camera");
  for (const asset of ["liveness.css", "logo.png"]) {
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

    const challenge = challenges.start({
      subject: identity.subject, acr: auth.acr, state: auth.state, nonce: auth.nonce,
    }, cookieId(req, challengeCookie), scenario === "expiry", now);
    res.cookie(challengeCookie, challenge.id, { ...cookieOptions, maxAge: callbackTtl });
    challengePage(res, { simulation: Boolean(simulator), csrf: challenge.csrf, enrolled: challenge.enrolled });
  });

  app.post("/challenge/frame", sameOrigin, (req, res, next) => {
    if (!req.is("application/octet-stream")) return invalid(res, 415);
    if (!challenges.acceptsFrame(cookieId(req, challengeCookie), req.get("x-camera-csrf"))) return invalid(res, 403);
    next();
  }, express.raw({ limit: frameBytes, inflate: false }), async (req, res) => {
    const frame: unknown = req.body;
    if (!Buffer.isBuffer(frame)) return invalid(res);
    if (frame.length !== frameBytes) {
      frame.fill(0);
      return invalid(res);
    }
    const observation = await challenges.analyzeFrame(cookieId(req, challengeCookie), req.get("x-camera-csrf"), frame);
    return observation ? res.json(observation) : invalid(res, 403);
  });

  app.post("/challenge", sameOrigin, formOnly, parseForm, async (req, res) => {
    const body: { csrf?: unknown; action?: unknown } | undefined = req.body;
    // Consome o desafio antes da assinatura assíncrona.
    const completion = challenges.complete(cookieId(req, challengeCookie), body?.csrf, body?.action);
    if (completion.kind === "forbidden") return invalid(res, 403);
    if (completion.kind === "invalid-action") return invalid(res);
    res.clearCookie(challengeCookie, cookieOptions);

    if (completion.kind !== "verified") {
      const failures = {
        unavailable: ["temporarily_unavailable", "MFA-DESAFIO-INDISPONIVEL"],
        cancelled: ["access_denied", "MFA-CANCELADO"],
        denied: ["access_denied", "MFA-VERIFICACAO-FACIAL-RECUSADA"],
      } as const;
      const [error, diagnostic] = failures[completion.kind];
      return returnError(res, error, completion.state, diagnostic);
    }

    let token: string;
    try {
      token = await signer.issue(completion.subject, completion.acr, completion.nonce);
    } catch {
      return returnError(res, "temporarily_unavailable", completion.state, "MFA-ASSINATURA-INDISPONIVEL");
    }
    noteReturn(res, "MFA-ID-TOKEN-EMITIDO");
    postForm(res, config.redirectUri, {
      id_token: token, ...(completion.state === undefined ? {} : { state: completion.state }),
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
