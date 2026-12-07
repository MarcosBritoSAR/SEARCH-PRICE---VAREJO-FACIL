// Mostra as impressoras instaladas, para preencher IMPRESSORA_NOME no .env.
import { execFile } from "node:child_process";

const command = process.platform === "win32"
  ? ["powershell.exe", ["-NoProfile", "-Command", "Get-Printer | Select-Object Name, ShareName, Shared, PortName | Format-Table -AutoSize"]]
  : ["lpstat", ["-p", "-d"]];

execFile(command[0], command[1], (error, stdout, stderr) => {
  if (error) {
    console.error(`Não consegui listar as impressoras: ${(stderr || error.message).trim()}`);
    process.exitCode = 1;
    return;
  }
  console.log(stdout.trim() || "Nenhuma impressora instalada.");
  console.log(process.platform === "win32"
    ? "\nUse em IMPRESSORA_NOME o nome do compartilhamento (ShareName) da Elgin L42 Pro."
    : "\nUse em IMPRESSORA_NOME o nome da fila que aparece depois de \"impressora\"/\"printer\".");
});
