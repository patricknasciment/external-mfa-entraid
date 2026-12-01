import { createHash, createPrivateKey, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  createLocalJWKSet, createRemoteJWKSet, customFetch, decodeProtectedHeader, exportJWK, generateKeyPair, jwtVerify, SignJWT,
} from "jose";
import type { JWTPayload } from "jose";
import { guid } from "./config.ts";
import type { Config, Integration } from "./config.ts";

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Objeto inválido");
  return value as Record<string, unknown>;
}

export function field(body: Record<string, unknown>, name: string, max: number, optional = false) {
  if (!Object.hasOwn(body, name) && optional) return undefined;
  const value = Object.hasOwn(body, name) ? body[name] : undefined;
  const control = name === "claims" ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/;
  if (typeof value !== "string" || !value || value.length > max || control.test(value)) {
    throw new Error("Campo inválido");
  }
  return value;
}

const faceAcr = [
  "inherence", "possessionorinherence", "knowledgeorinherence", "knowledgeorpossessionorinherence",
];
export class UnsupportedFaceRequest extends Error {}
export class EntraUnavailable extends Error {}
const entraClockSkew = 30;
export class OidcValidationError extends Error {
  readonly diagnostic: string;

  constructor(diagnostic: string) {
    super();
    this.diagnostic = diagnostic;
  }
}

export const simulatedClaims = {
  id_token: {
    acr: { essential: true, values: ["possessionorinherence"] },
    amr: { essential: true, values: ["face"] },
  },
};

export function parseAuthorization(body: Record<string, unknown>, config: Config) {
  if (field(body, "client_id", 256) !== config.clientId) throw new OidcValidationError("MFA-CLIENTE");
  if (field(body, "redirect_uri", 2048) !== config.redirectUri) throw new OidcValidationError("MFA-RETORNO");
  if (field(body, "scope", 32) !== "openid" || field(body, "response_mode", 32) !== "form_post"
    || !["id_token", "Id_token"].includes(field(body, "response_type", 32) ?? "")) {
    throw new OidcValidationError("MFA-FORMATO");
  }
  function requestedValues(claim: unknown): string[] {
    const value = record(claim);
    if (value.essential !== undefined && typeof value.essential !== "boolean") throw new Error("Claims inválidos");
    if (typeof value.value === "string" && value.values === undefined) return [value.value];
    if (value.value !== undefined || !Array.isArray(value.values)
      || !value.values.every(item => typeof item === "string")) throw new Error("Claims inválidos");
    return value.values;
  }
  let acr: string | undefined;
  let methods: string[];
  try {
    const claims = record(JSON.parse(field(body, "claims", 8192)!));
    const idToken = record(claims.id_token);
    acr = requestedValues(idToken.acr).find(value => faceAcr.includes(value));
    methods = requestedValues(idToken.amr);
  } catch {
    throw new OidcValidationError("MFA-CLAIMS");
  }
  if (!acr || !methods.includes("face")) throw new UnsupportedFaceRequest();
  return {
    acr,
    hint: field(body, "id_token_hint", 16384)!,
    nonce: field(body, "nonce", 2048, true),
    state: field(body, "state", 4096, true),
  };
}

export function loadSigner(config: Config) {
  const key = createPrivateKey(readFileSync(config.signingKey));
  const cert = new X509Certificate(readFileSync(config.signingCert));
  if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
    || !cert.checkPrivateKey(key) || Date.now() < Date.parse(cert.validFrom) || Date.now() >= Date.parse(cert.validTo)) {
    throw new Error("Confira o par RSA de assinatura e a validade do certificado.");
  }
  const kid = createHash("sha256").update(cert.raw).digest("base64");
  const jwk = {
    ...cert.publicKey.export({ format: "jwk" }),
    kid, use: "sig", alg: "RS256", x5c: [cert.raw.toString("base64")],
  };
  const jwks = { keys: [jwk] };
  return {
    jwks,
    verify: createLocalJWKSet(jwks),
    issue(subject: string, acr: string, nonce?: string) {
      return new SignJWT({ acr, amr: ["face"], ...(nonce === undefined ? {} : { nonce }) })
        .setProtectedHeader({ alg: "RS256", typ: "JWT", kid })
        .setIssuer(config.issuer).setAudience(config.clientId).setSubject(subject)
        .setIssuedAt().setExpirationTime("2m").sign(key);
    },
  };
}

export interface HintIdentity {
  subject: string;
  expiresAt: number;
  replayKey: string;
  enrolled: boolean;
}

function verifiedHint(token: string, payload: JWTPayload, grace: number, enrolled: boolean, clockSkew = 0): HintIdentity {
  const exp = payload.exp;
  const iat = payload.iat;
  const nbf = payload.nbf;
  const subject = payload.sub;
  const now = Math.floor(Date.now() / 1000);
  if (typeof exp !== "number" || !Number.isSafeInteger(exp) || typeof iat !== "number" || !Number.isSafeInteger(iat)
    || (nbf !== undefined && !Number.isSafeInteger(nbf))) {
    throw new OidcValidationError("MFA-HINT-DATAS");
  }
  if (exp <= now - grace) throw new OidcValidationError("MFA-HINT-VENCIDO");
  if (iat > now + clockSkew) throw new OidcValidationError("MFA-HINT-IAT-FUTURO");
  if (nbf !== undefined && nbf > now + clockSkew) throw new OidcValidationError("MFA-HINT-NBF");
  if (!subject || subject.length > 255 || /[^\x21-\x7e]/.test(subject)) {
    throw new OidcValidationError("MFA-HINT-IDENTIDADE");
  }
  // Identifica a assinatura pelos bytes, inclusive se houver uma grafia Base64url alternativa.
  const signature = Buffer.from(token.split(".")[2], "base64url");
  return {
    subject, enrolled,
    expiresAt: (exp + grace) * 1000,
    replayKey: createHash("sha256").update(signature).digest("base64url"),
  };
}

export function createEntraVerifier(config: Integration, fetchOfficial = fetch) {
  const issuer = `${config.authority}/${config.tenantId}/v2.0`;
  const template = `${config.authority}/{tenantid}/v2.0`;
  let cached: { expires: number; keys: ReturnType<typeof createRemoteJWKSet> } | undefined;
  let loading: Promise<NonNullable<typeof cached>> | undefined;

  async function microsoftResponse(url: string, options: RequestInit) {
    let response: Response;
    try {
      response = await fetchOfficial(url, { ...options, redirect: "error" });
    } catch {
      throw new EntraUnavailable();
    }
    if (response.status !== 200) throw new EntraUnavailable();
    return response;
  }

  async function discover() {
    const url = `${config.authority}/common/v2.0/.well-known/openid-configuration`;
    const response = await microsoftResponse(url, { signal: AbortSignal.timeout(5000) });
    const metadata = record(await response.json());
    if (metadata.issuer !== template || typeof metadata.jwks_uri !== "string") throw new EntraUnavailable();
    const jwksUrl = new URL(metadata.jwks_uri);
    if (jwksUrl.origin !== config.authority || jwksUrl.username || jwksUrl.password || jwksUrl.hash || jwksUrl.search) {
      throw new EntraUnavailable();
    }
    return {
      expires: Date.now() + 3_600_000,
      keys: createRemoteJWKSet(jwksUrl, {
        timeoutDuration: 5000, cooldownDuration: 30_000, cacheMaxAge: 600_000,
        [customFetch]: async (url, options) => {
          const jwksResponse = await microsoftResponse(url, options);
          const jwks = record(await jwksResponse.json());
          if (!Array.isArray(jwks.keys)) throw new Error("JWKS inválido");
          const keys = jwks.keys.map(record).filter(key => key.issuer === template || key.issuer === issuer);
          return Response.json({ keys });
        },
      }),
    };
  }

  return async (token: string): Promise<HintIdentity> => {
    let header: ReturnType<typeof decodeProtectedHeader>;
    try {
      header = decodeProtectedHeader(token);
    } catch {
      throw new OidcValidationError("MFA-HINT-FORMATO");
    }
    // Usado apenas para selecionar uma chave oficial após as verificações abaixo.
    if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid || header.kid.length > 256) {
      throw new OidcValidationError("MFA-HINT-FORMATO");
    }
    if (!cached || Date.now() >= cached.expires) {
      loading ??= discover().finally(() => { loading = undefined; });
      cached = await loading;
    }
    const { payload } = await jwtVerify(token, cached.keys, {
      algorithms: ["RS256"], issuer, audience: config.clientId,
      requiredClaims: ["exp", "iat", "sub", "tid", "oid"],
      clockTolerance: Math.max(config.expiredHintGrace, entraClockSkew),
    });
    if (payload.aud !== config.clientId || payload.tid !== config.tenantId || payload.ver !== "2.0"
      || typeof payload.oid !== "string" || !guid.test(payload.oid)) throw new OidcValidationError("MFA-HINT-IDENTIDADE");
    return verifiedHint(token, payload, config.expiredHintGrace, payload.oid.toLowerCase() === config.userId, entraClockSkew);
  };
}

export async function createSimulator(config: Config) {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const key = { ...await exportJWK(publicKey), kid: "hint-local", alg: "RS256", use: "sig" };
  const keys = createLocalJWKSet({ keys: [key] });
  const issuer = config.issuer + "/sim";
  const subject = "usuario-de-demonstracao";
  return {
    subject,
    issue(nonce: string, state: string) {
      return new SignJWT({ nonce, state })
        .setProtectedHeader({ alg: "RS256", typ: "JWT", kid: key.kid })
        .setIssuer(issuer).setAudience(config.clientId).setSubject(subject)
        .setIssuedAt().setExpirationTime("2m").sign(privateKey);
    },
    async verify(token: string, nonce: string, state: string) {
      const { payload } = await jwtVerify(token, keys, {
        issuer, audience: config.clientId, subject, algorithms: ["RS256"],
        requiredClaims: ["iat", "exp", "nonce", "state"],
      });
      if (payload.nonce !== nonce || payload.state !== state) throw new Error("Fluxo inválido");
      return verifiedHint(token, payload, 0, true);
    },
  };
}
