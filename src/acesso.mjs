// Acesso pela rede da loja (celulares e outros computadores).
//
// - PIN: com ACESSO_PIN no .env, quem acessa de outro aparelho precisa digitar o
//   PIN uma vez (fica lembrado por 1 ano naquele navegador). O próprio
//   computador do servidor não pede PIN. Assim um cliente no Wi-Fi da loja não
//   consegue imprimir etiquetas nem limpar a fila.
// - HTTPS: o navegador do celular só libera a câmera em endereço https. O
//   servidor cria sozinho um certificado próprio (com o openssl que já vem no
//   Mac) e abre uma segunda porta https. Na primeira vez o celular mostra um
//   aviso de "conexão não particular": toque em Avançado → Continuar.

import { createHash, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

const COOKIE = "bp_acesso";

export function localAddresses() {
  const list = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) list.push(entry.address);
    }
  }
  return list;
}

export function isLoopback(request) {
  const address = request.socket?.remoteAddress ?? "";
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

export class AccessGuard {
  constructor(pin) {
    this.pin = String(pin ?? "").trim();
    this.token = this.pin ? createHash("sha256").update(`busca-preco:${this.pin}`).digest("hex") : null;
  }

  get enabled() {
    return Boolean(this.pin);
  }

  allowed(request) {
    if (!this.enabled || isLoopback(request)) return true;
    const cookie = String(request.headers.cookie ?? "")
      .split(";")
      .map((part) => part.trim().split("="))
      .find(([name]) => name === COOKIE)?.[1];
    if (!cookie || cookie.length !== this.token.length) return false;
    return timingSafeEqual(Buffer.from(cookie), Buffer.from(this.token));
  }

  check(pin) {
    const given = Buffer.from(String(pin ?? "").trim());
    const expected = Buffer.from(this.pin);
    return this.enabled && given.length === expected.length && timingSafeEqual(given, expected);
  }

  cookie(secure) {
    return `${COOKIE}=${this.token}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
  }
}

// Certificado próprio para o https da rede local (gerado uma vez e reaproveitado).
// Mac/Linux: openssl. Windows: PowerShell (New-SelfSignedCertificate), ou o
// openssl que vem com o Git para Windows, se existir.
function run(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { windowsHide: true }, (error, _stdout, stderr) => {
      if (error) reject(new Error((stderr || error.message).trim().split("\n")[0]));
      else resolve();
    });
  });
}

function opensslCandidates() {
  const list = ["openssl"];
  if (process.platform === "win32") {
    for (const base of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs")]) {
      if (base) list.push(join(base, "Git", "usr", "bin", "openssl.exe"), join(base, "Git", "mingw64", "bin", "openssl.exe"));
    }
  }
  return list;
}

async function createWithOpenssl(keyFile, certFile, names) {
  let lastError = null;
  for (const command of opensslCandidates()) {
    try {
      await run(command, [
        "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "3650",
        "-keyout", keyFile, "-out", certFile,
        "-subj", "/CN=Busca Preco",
        "-addext", `subjectAltName=${names.join(",")}`,
      ]);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("openssl não encontrado");
}

const PFX_PASSWORD = "busca-preco";

async function createWithPowerShell(pfxFile, ips) {
  const san = ["DNS=localhost", "IPAddress=127.0.0.1", ...ips.map((ip) => `IPAddress=${ip}`)].join("&");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$cert = New-SelfSignedCertificate -Subject 'CN=Busca Preco' -TextExtension @('2.5.29.17={text}${san}') -CertStoreLocation 'Cert:\\CurrentUser\\My' -NotAfter (Get-Date).AddYears(10) -KeyExportPolicy Exportable -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256`,
    `$senha = ConvertTo-SecureString -String '${PFX_PASSWORD}' -Force -AsPlainText`,
    `try { Export-PfxCertificate -Cert $cert -FilePath '${pfxFile.replace(/'/g, "''")}' -Password $senha -CryptoAlgorithmOption AES256_SHA256 | Out-Null }`,
    `catch { Export-PfxCertificate -Cert $cert -FilePath '${pfxFile.replace(/'/g, "''")}' -Password $senha | Out-Null }`,
    "Remove-Item -Path $cert.PSPath",
  ].join("; ");
  await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script]);
}

export async function ensureCertificate(dir) {
  const keyFile = join(dir, "chave.pem");
  const certFile = join(dir, "certificado.pem");
  const pfxFile = join(dir, "certificado.pfx");
  if (existsSync(keyFile) && existsSync(certFile)) return { key: readFileSync(keyFile), cert: readFileSync(certFile) };
  if (existsSync(pfxFile)) return { pfx: readFileSync(pfxFile), passphrase: PFX_PASSWORD };

  mkdirSync(dir, { recursive: true });
  const ips = localAddresses();
  try {
    await createWithOpenssl(keyFile, certFile, ["DNS:localhost", "IP:127.0.0.1", ...ips.map((ip) => `IP:${ip}`)]);
    return { key: readFileSync(keyFile), cert: readFileSync(certFile) };
  } catch (error) {
    if (process.platform !== "win32") {
      throw new Error(`não foi possível criar o certificado com o openssl (${error.message})`);
    }
  }
  try {
    await createWithPowerShell(pfxFile, ips);
    return { pfx: readFileSync(pfxFile), passphrase: PFX_PASSWORD };
  } catch (error) {
    throw new Error(`não foi possível criar o certificado pelo PowerShell (${error.message})`);
  }
}
