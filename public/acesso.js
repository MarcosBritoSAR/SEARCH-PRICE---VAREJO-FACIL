// Chamada à API do Busca Preço que pede o PIN de acesso quando necessário
// (só acontece em celulares e outros computadores, se ACESSO_PIN estiver no .env).
(function () {
  let asking = null;

  async function unlock() {
    if (!asking) {
      asking = (async () => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const pin = window.prompt(attempt ? "PIN incorreto. Digite o PIN de acesso do Busca Preço:" : "Digite o PIN de acesso do Busca Preço:");
          if (!pin) return false;
          const response = await fetch("/api/acesso", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ pin }),
          });
          if (response.ok) return true;
        }
        return false;
      })().finally(() => { setTimeout(() => { asking = null; }, 0); });
    }
    return asking;
  }

  window.bpFetch = async function bpFetch(path, options = {}) {
    const response = await fetch(path, options);
    if (response.status !== 401) return response;
    const data = await response.clone().json().catch(() => ({}));
    if (data.code !== "PIN") return response;
    return (await unlock()) ? fetch(path, options) : response;
  };
})();
