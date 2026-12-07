// Envio dos comandos da etiqueta (EPL/ZPL) para a Elgin L42 Pro.
//
// Impressora térmica de etiquetas recebe a linguagem dela "crua" (RAW), sem
// passar pelo desenho do driver. Há três caminhos, conforme a instalação:
//
//   rede     → L42 Pro Full ligada no cabo de rede: envia direto para IP:9100.
//   cups     → Mac ou Linux com a impressora instalada no sistema (USB): usa
//              `lp -d <fila> -o raw`.
//   windows  → Windows com a impressora instalada: envia os comandos RAW à fila.
//   arquivo  → só grava os comandos num arquivo (para teste, sem impressora).
//
// O modo é escolhido no .env (IMPRESSORA_MODO). Se não for informado, é
// deduzido: com IMPRESSORA_IP usa rede; com IMPRESSORA_NOME usa cups no
// Mac/Linux e windows no Windows.

import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function printerConfigFromEnv(env = process.env, platform = process.platform) {
  const host = env.IMPRESSORA_IP?.trim() || "";
  const name = env.IMPRESSORA_NOME?.trim() || "";
  const file = env.IMPRESSORA_ARQUIVO?.trim() || "";
  let mode = env.IMPRESSORA_MODO?.trim().toLowerCase() || "";
  if (!mode) {
    if (host) mode = "rede";
    else if (name) mode = platform === "win32" ? "windows" : "cups";
    else if (file) mode = "arquivo";
  }
  return {
    mode,
    host,
    port: Number(env.IMPRESSORA_PORTA ?? 9100) || 9100,
    name,
    file,
  };
}

export function describePrinter(config) {
  switch (config.mode) {
    case "rede": return `Elgin L42 Pro na rede (${config.host}:${config.port})`;
    case "cups": return `Fila de impressão "${config.name}"`;
    case "windows": return `Impressora Windows "${config.name}"`;
    case "arquivo": return `Arquivo de teste (${config.file})`;
    default: return "";
  }
}

export function printerProblem(config) {
  if (!config.mode) return "Impressora não configurada. Defina IMPRESSORA_IP ou IMPRESSORA_NOME no arquivo .env.";
  if (config.mode === "rede" && !config.host) return "Informe IMPRESSORA_IP no .env.";
  if ((config.mode === "cups" || config.mode === "windows") && !config.name) return "Informe IMPRESSORA_NOME no .env.";
  if (config.mode === "arquivo" && !config.file) return "Informe IMPRESSORA_ARQUIVO no .env.";
  if (!["rede", "cups", "windows", "arquivo"].includes(config.mode)) {
    return `IMPRESSORA_MODO inválido: "${config.mode}". Use rede, cups, windows ou arquivo.`;
  }
  return null;
}

function fail(message) {
  return Object.assign(new Error(message), { status: 502 });
}

function sendTcp({ host, port }, data) {
  return new Promise((resolve, reject) => {
    const socket = new Socket();
    socket.setTimeout(8_000);
    socket.once("timeout", () => {
      socket.destroy();
      reject(fail(`A impressora ${host}:${port} não respondeu. Confira se está ligada e na rede.`));
    });
    socket.once("error", (error) => {
      reject(fail(`Não consegui conectar na impressora ${host}:${port} (${error.code ?? error.message}).`));
    });
    socket.connect(port, host, () => {
      socket.end(data, () => resolve());
    });
  });
}

function sendCups({ name }, data) {
  return new Promise((resolve, reject) => {
    const child = spawn("lp", ["-d", name, "-o", "raw"], { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => reject(fail(`Não foi possível chamar o comando lp (${error.message}).`)));
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(fail(`O sistema recusou a impressão na fila "${name}": ${stderr.trim() || `código ${code}`}`));
    });
    child.stdin.end(data);
  });
}

async function sendWindowsPrinter({ name }, data) {
  const dir = await mkdtemp(join(tmpdir(), "etiqueta-"));
  const file = join(dir, "etiqueta.prn");
  const script = join(dir, "imprimir-raw.ps1");
  try {
    await writeFile(file, data);
    await writeFile(script, String.raw`
Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class RawPrinter {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private class DOC_INFO_1 {
        public string pDocName;
        public string pOutputFile;
        public string pDatatype;
    }

    [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool OpenPrinter(string name, out IntPtr printer, IntPtr defaults);
    [DllImport("winspool.drv", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern uint StartDocPrinter(IntPtr printer, int level, [In] DOC_INFO_1 info);
    [DllImport("winspool.drv", SetLastError = true)]
    private static extern bool StartPagePrinter(IntPtr printer);
    [DllImport("winspool.drv", SetLastError = true)]
    private static extern bool WritePrinter(IntPtr printer, byte[] data, uint length, out uint written);
    [DllImport("winspool.drv", SetLastError = true)]
    private static extern bool EndPagePrinter(IntPtr printer);
    [DllImport("winspool.drv", SetLastError = true)]
    private static extern bool EndDocPrinter(IntPtr printer);
    [DllImport("winspool.drv", SetLastError = true)]
    private static extern bool ClosePrinter(IntPtr printer);

    private static void Check(bool success) {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    public static void Send(string name, byte[] data) {
        IntPtr printer;
        Check(OpenPrinter(name, out printer, IntPtr.Zero));
        try {
            var info = new DOC_INFO_1 { pDocName = "Etiqueta de preco", pDatatype = "RAW" };
            if (StartDocPrinter(printer, 1, info) == 0) Check(false);
            try {
                Check(StartPagePrinter(printer));
                try {
                    uint written;
                    Check(WritePrinter(printer, data, (uint)data.Length, out written));
                    if (written != data.Length) throw new Exception("O Windows enviou dados incompletos para a impressora.");
                } finally {
                    Check(EndPagePrinter(printer));
                }
            } finally {
                Check(EndDocPrinter(printer));
            }
        } finally {
            ClosePrinter(printer);
        }
    }
}
"@
try {
    [RawPrinter]::Send($args[0], [System.IO.File]::ReadAllBytes($args[1]))
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
`);
    await new Promise((resolve, reject) => {
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, name, file], { windowsHide: true }, (error, stdout, stderr) => {
        if (error) reject(fail(`O Windows recusou a impressão em "${name}": ${(stderr || stdout || error.message).trim()}`));
        else resolve();
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function sendToPrinter(config, commands) {
  const problem = printerProblem(config);
  if (problem) throw Object.assign(new Error(problem), { status: 503 });
  // ZPL leva acentos em UTF-8 (^CI28); EPL é só ASCII.
  const data = Buffer.from(commands, "utf8");
  switch (config.mode) {
    case "rede": return sendTcp(config, data);
    case "cups": return sendCups(config, data);
    case "windows": return sendWindowsPrinter(config, data);
    case "arquivo": return writeFile(config.file, data);
    default: throw fail("Modo de impressão desconhecido.");
  }
}
