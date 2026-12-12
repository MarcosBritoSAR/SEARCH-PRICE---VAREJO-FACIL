@echo off
chcp 65001 >nul
title Busca Preco - servidor
cd /d "%~dp0"
echo ============================================
echo   BUSCA PRECO - iniciando o servidor
echo ============================================
echo.
echo Parando o Busca Preco que estiver rodando (porta 4173)...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-NetTCPConnection -LocalPort 4173,4443 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique | Where-Object { (Get-Process -Id $_ -ErrorAction SilentlyContinue).ProcessName -eq 'node' } | ForEach-Object { Stop-Process -Id $_ -Force }"
timeout /t 2 /nobreak >nul
echo.
node server.mjs
echo.
echo O servidor parou. Aperte uma tecla para fechar esta janela.
pause >nul
