import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { JWTPayload } from "jose";
import { readConfig } from "../src/config.ts";
import { FaceAttempt } from "../src/domain/face-attempt.ts";
import { openFaceStore } from "../src/infrastructure/face-store.ts";
import { createEntraVerifier, EntraUnavailable, OidcValidationError, parseAuthorization, simulatedClaims, UnsupportedFaceRequest } from "../src/oidc.ts";

const tenant = randomUUID();
const account = randomUUID();
const authority = "https://login.microsoftonline.com";
const issuer = `${authority}/${tenant}/v2.0`;
const template = `${authority}/{tenantid}/v2.0`;
const discovery = `${authority}/common/v2.0/.well-known/openid-configuration`;
const jwks = `${authority}/common/discovery/v2.0/keys`;
const config = readConfig({
  MODE: "integration", ISSUER: "https://lab.example",
  AUTHORIZATION_ENDPOINT: "https://lab.example/authorize", JWKS_URI: "https://lab.example/jwks",
  CLIENT_ID: "demo-client", SIGNING_KEY_FILE: "test.pem", SIGNING_CERT_FILE: "test-cert.pem",
  ENTRA_TENANT_ID: tenant, ENTRA_USER_OBJECT_ID: account,
});
assert(config.mode === "integration");

test("aceita form_post documentado e restringe o retorno e os métodos", () => {
  const body = {
    scope: "openid", response_type: "Id_token", response_mode: "form_post",
    client_id: config.clientId, redirect_uri: config.redirectUri, id_token_hint: "token",
    claims: JSON.stringify(simulatedClaims, null, 2), nonce: "nonce", state: "contexto&acento=simulação",
    extra: "ignorado",
  };
  assert.equal(parseAuthorization(body, config).acr, "possessionorinherence");
  assert.equal(parseAuthorization(body, config).state, body.state);
  assert.throws(() => parseAuthorization({ ...body, redirect_uri: config.redirectUri + "/" }, config));
  assert.throws(() => parseAuthorization({ ...body, client_id: [config.clientId, config.clientId] }, config));
  assert.throws(() => parseAuthorization({ ...body, claims: JSON.stringify({
    id_token: { acr: { values: ["possession"] }, amr: { values: ["face"] } },
  }) }, config), UnsupportedFaceRequest);
  assert.throws(() => parseAuthorization({ ...body, claims: JSON.stringify({
    id_token: { acr: { values: ["inherence"] }, amr: { values: ["sms"] } },
  }) }, config));
});

test("restringe assinatura, origem das chaves, identidade e validade do hint Entra", async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const foreign = await generateKeyPair("RS256");
  const publicJwk = { ...await exportJWK(publicKey), kid: "test", issuer: template, use: "sig" };
  const foreignJwk = { ...await exportJWK(foreign.publicKey), kid: "foreign",
    issuer: `${authority}/${randomUUID()}/v2.0`, use: "sig" };
  const requests: string[] = [];
  const fakeFetch: typeof fetch = async (url, options) => {
    requests.push(String(url));
    assert.equal(options?.redirect, "error");
    if (String(url) === discovery) return Response.json({ issuer: template, jwks_uri: jwks });
    assert.equal(String(url), jwks);
    return Response.json({ keys: [publicJwk, foreignJwk] });
  };
  const verify = createEntraVerifier(config, fakeFetch);
  const now = Math.floor(Date.now() / 1000);
  function issue(overrides: JWTPayload = {}, key = privateKey, kid = "test") {
    return new SignJWT({
      iss: issuer, aud: config.clientId, tid: tenant, oid: account, sub: "pairwise-id", ver: "2.0",
      iat: now - 90, exp: now - 60, ...overrides,
    }).setProtectedHeader({ alg: "RS256", kid }).sign(key);
  }
  const token = await issue();
  const offline = createEntraVerifier(config, async () => { throw new TypeError("network unavailable"); });
  await assert.rejects(() => offline(token), EntraUnavailable);
  assert.equal((await verify(token)).subject, "pairwise-id");
  assert.equal((await verify(token)).enrolled, true);
  assert.equal((await verify(await issue({ oid: randomUUID() }))).enrolled, false);
  await assert.rejects(async () => verify(await issue({ tid: randomUUID() })));
  await assert.rejects(async () => verify(await issue({ aud: "outro-cliente" })));
  await assert.rejects(async () => verify(await issue({ iss: issuer + "/other" })));
  await assert.rejects(async () => verify(await issue({ exp: now - 130 })));
  assert.equal((await verify(await issue({ iat: now + 18, nbf: now + 18, exp: now - 1 }))).enrolled, true);
  const temporalError = (diagnostic: string) => (error: unknown) => error instanceof OidcValidationError && error.diagnostic === diagnostic;
  await assert.rejects(async () => verify(await issue({ nbf: now + 60 })), temporalError("MFA-HINT-NBF"));
  await assert.rejects(async () => verify(await issue({ iat: now + 60 })), temporalError("MFA-HINT-IAT-FUTURO"));
  const olderHint = await verify(await issue({ iat: now - 3600, exp: now - 1 }));
  assert.equal(olderHint.enrolled, true);
  assert.equal(olderHint.expiresAt, (now - 1 + config.expiredHintGrace) * 1000);
  const longerHint = await verify(await issue({ iat: now - 3600, exp: now + 3600 }));
  assert.equal(longerHint.enrolled, true);
  assert.equal(longerHint.expiresAt, (now + 3600 + config.expiredHintGrace) * 1000);
  await assert.rejects(async () => verify(await issue({}, foreign.privateKey)));
  await assert.rejects(async () => verify(await issue({}, foreign.privateKey, "foreign")));
  const strict = createEntraVerifier({ ...config, expiredHintGrace: 0 }, fakeFetch);
  await assert.rejects(() => strict(token));
  assert.equal((await strict(await issue({ exp: now + 60 }))).enrolled, true);
  assert.deepEqual(requests, [discovery, jwks, discovery, jwks]);
});

function sample(index: number) {
  const vector = new Float32Array(128);
  vector[index] = 1;
  return vector;
}

test("cadastra somente a primeira referência e bloqueia um rosto diferente", () => {
  const store = openFaceStore(":memory:", randomBytes(32));
  const original = [sample(0), sample(0), sample(0)];
  const other = [sample(1), sample(1), sample(1)];
  try {
    assert.equal(store.exists("conta"), false);
    assert.equal(store.verifyOrEnroll("conta", [sample(0), sample(1), sample(0)]), false);
    assert.equal(store.exists("conta"), false);
    assert.equal(store.verifyOrEnroll("conta", original), true);
    assert.equal(store.exists("conta"), true);
    assert.equal(store.verifyOrEnroll("conta", other), false);
    assert.equal(store.verifyOrEnroll("conta", original), true);
    assert.equal(store.verifyOrEnroll("outra-conta", other), true);
  } finally {
    store.close();
  }
});

test("exige prova de vida consecutiva para concluir e recusa apresentação falsa", () => {
  const attempt = new FaceAttempt();
  const verdict = () => true;
  for (const result of ["live", "no-face", "live", "live"] as const) {
    const observation = result === "live" ? { result, embedding: sample(0) } : { result };
    assert.equal(attempt.observe(observation, verdict), result);
    assert.equal(attempt.outcome, undefined);
  }
  assert.equal(attempt.observe({ result: "live", embedding: sample(0) }, verdict), "finished");
  assert.equal(attempt.outcome, "verified");
  const spoof = new FaceAttempt();
  assert.equal(spoof.observe({ result: "spoof" }, verdict), "spoof");
  assert.equal(spoof.observe({ result: "spoof" }, verdict), "spoof");
  assert.equal(spoof.observe({ result: "spoof" }, verdict), "finished");
  assert.equal(spoof.outcome, "denied");
});
