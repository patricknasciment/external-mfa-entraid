import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { constants } from "node:fs";
import { join } from "node:path";

const gitOpenSsl = join(process.env.ProgramFiles ?? "C:/Program Files", "Git", "usr", "bin", "openssl.exe");
const openssl = process.env.OPENSSL_EXE || (process.platform === "win32" && existsSync(gitOpenSsl) ? gitOpenSsl : "openssl");
const config = "[req]\ndistinguished_name = dn\n[dn]\n";

function createPair(name: string, subject: string, extensions: string[]) {
  const key = `.local/${name}-key.pem`;
  const cert = `.local/${name}-cert.pem`;
  if (existsSync(key) && existsSync(cert)) return;
  if (existsSync(key) || existsSync(cert)) throw new Error(`Par ${name} incompleto em .local. Confira os arquivos.`);
  const result = spawnSync(openssl, [
    "req", "-x509", "-newkey", "rsa:2048", "-noenc", "-sha256", "-days", "365",
    "-config", ".local/openssl.cnf", "-subj", `/CN=${subject}`, "-keyout", key, "-out", cert,
    ...extensions.flatMap(extension => ["-addext", extension]),
  ], { stdio: "ignore", windowsHide: true });
  if (result.status !== 0) throw new Error(`Falha ao gerar ${name}. Verifique o OpenSSL 3 e OPENSSL_EXE.`);
}

try {
  mkdirSync(".local", { recursive: true, mode: 0o700 });
  writeFileSync(".local/openssl.cnf", config, { mode: 0o600 });
  createPair("signing", "External MFA Lab Signing", ["basicConstraints=critical,CA:FALSE", "keyUsage=critical,digitalSignature"]);
  createPair("tls", "localhost", [
    "basicConstraints=critical,CA:FALSE", "keyUsage=critical,digitalSignature,keyEncipherment",
    "extendedKeyUsage=serverAuth", "subjectAltName=DNS:localhost",
  ]);
  if (!existsSync(".env")) copyFileSync(".env.example", ".env", constants.COPYFILE_EXCL);
  const faceKey = ".local/face-store.key";
  if (!existsSync(faceKey)) writeFileSync(faceKey, randomBytes(32), { flag: "wx", mode: 0o600 });
  console.log("Material de desenvolvimento preparado em .local e .env.");
} catch (error) {
  console.error(error instanceof Error ? error.message : "Falha na preparação local.");
  process.exitCode = 1;
}
