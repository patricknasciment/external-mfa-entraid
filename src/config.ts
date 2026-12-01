export const discoveryPath = "/.well-known/openid-configuration";
export const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const authorities = {
  global: "https://login.microsoftonline.com",
  usgov: "https://login.microsoftonline.us",
  china: "https://login.partner.microsoftonline.cn",
} as const;

export function readConfig(env: NodeJS.ProcessEnv) {
  function required(name: string) {
    const value = env[name]?.trim();
    if (!value) throw new Error(`Preencha ${name} no .env.`);
    return value;
  }

  function integer(name: string, fallback: string, min: number, max: number) {
    const value = env[name] ?? fallback;
    if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
      throw new Error(`Valor inválido para ${name}.`);
    }
    return Number(value);
  }

  const mode = required("MODE");
  if (mode !== "simulation" && mode !== "integration") throw new Error("MODE inválido.");
  const port = integer("PORT", "3443", 1, 65535);
  const issuer = required("ISSUER");
  let origin: string;
  try {
    origin = new URL(issuer).origin;
    if (!issuer.startsWith("https://") || issuer !== origin) throw new Error();
  } catch {
    throw new Error("ISSUER deve ser uma origem HTTPS canônica sem barra final.");
  }
  if (mode === "simulation" && issuer !== `https://localhost:${port}`) {
    throw new Error("Configure ISSUER como https://localhost:PORT na simulação.");
  }
  function endpoint(name: string, reserved: string[]) {
    const value = required(name);
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error(`URL inválida para ${name}.`);
    }
    if (value !== issuer + url.pathname || !/^\/(?:[\w.-]+\/)*[\w.-]+$/.test(url.pathname)
      || reserved.includes(url.pathname) || url.pathname.startsWith("/sim/") || url.pathname.startsWith("/challenge/")
      || url.pathname.startsWith("/camera/")) {
      throw new Error(`Configure ${name} com um caminho HTTPS distinto sob ISSUER.`);
    }
    return url;
  }

  const authorization = endpoint("AUTHORIZATION_ENDPOINT", [discoveryPath, "/sim", "/app.css", "/challenge"]);
  const jwks = endpoint("JWKS_URI", [discoveryPath, "/sim", "/app.css", "/challenge", authorization.pathname]);
  const clientId = required("CLIENT_ID");
  if (clientId.length > 256) throw new Error("Confira CLIENT_ID.");

  const common = {
    issuer, authorization, jwks, clientId, port,
    signingKey: required("SIGNING_KEY_FILE"),
    signingCert: required("SIGNING_CERT_FILE"),
  };
  if (mode === "simulation") {
    return { ...common, mode, redirectUri: issuer + "/sim/callback",
      tlsKey: required("TLS_KEY_FILE"), tlsCert: required("TLS_CERT_FILE") } as const;
  }

  const cloud = env.ENTRA_CLOUD ?? "global";
  if (!Object.hasOwn(authorities, cloud)) throw new Error("ENTRA_CLOUD inválido.");
  const authority = authorities[cloud as keyof typeof authorities];
  const tenantId = required("ENTRA_TENANT_ID").toLowerCase();
  const userId = required("ENTRA_USER_OBJECT_ID").toLowerCase();
  if (!guid.test(tenantId) || !guid.test(userId)) throw new Error("Os IDs de tenant e usuário devem ser GUIDs.");
  return { ...common, mode, authority, tenantId, userId,
    redirectUri: authority + "/common/federation/externalauthprovider",
    expiredHintGrace: integer("ENTRA_HINT_EXPIRY_GRACE_SECONDS", "120", 0, 120),
  } as const;
}

export type Config = ReturnType<typeof readConfig>;
export type Integration = Extract<Config, { mode: "integration" }>;
