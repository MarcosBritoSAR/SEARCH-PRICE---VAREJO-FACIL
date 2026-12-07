// Padrão de tela do Busca Preço: "compacto" (monitor de 14″) ou "ampliado" (19″).
// Roda antes de desenhar a página, para não piscar. A escolha fica salva neste
// computador (cada terminal tem o seu monitor). Também aceita ?layout=compacto|ampliado.
(function () {
  var KEY = "buscaPreco.layout";
  var MODES = ["compacto", "ampliado"];
  var valid = function (mode) { return MODES.indexOf(mode) !== -1; };

  var mode = new URLSearchParams(location.search).get("layout");
  if (!valid(mode)) {
    try { mode = localStorage.getItem(KEY); } catch (error) { mode = null; }
  }
  if (!valid(mode)) {
    // Sem escolha salva: sugere pelo monitor (resolução, não polegadas).
    // 1366x768 / 1280x720 → compacto; 1440x900, 1600x900, 1280x1024 ou maior → ampliado.
    var w = screen.width;
    var h = screen.height;
    mode = (w >= 1440 && h >= 900) || h >= 1024 ? "ampliado" : "compacto";
  }
  document.documentElement.dataset.layout = mode;

  window.buscaPrecoLayout = {
    get mode() { return document.documentElement.dataset.layout; },
    set: function (next) {
      if (!valid(next)) return;
      document.documentElement.dataset.layout = next;
      try { localStorage.setItem(KEY, next); } catch (error) { /* sem armazenamento: vale só nesta aba */ }
    },
  };
})();
