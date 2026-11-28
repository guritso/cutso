(function () {
  var backBtn = document.getElementById("errBack");
  if (backBtn) {
    backBtn.addEventListener("click", function () {
      if (window.history.length > 1) window.history.back();
      else window.location.href = "/";
    });
  }
  var lang = "en";
  try {
    var saved = localStorage.getItem("cutso_lang");
    if (saved === "pt" || saved === "es" || saved === "en") lang = saved;
    else {
      var raw = (navigator.languages && navigator.languages[0]) || navigator.language || "en";
      var base = String(raw).toLowerCase().split(/[-_]/)[0];
      if (base === "pt" || base === "es") lang = base;
    }
  } catch (e) {}
  if (lang === "en") return;
  var i18n = {
    pt: {
      home: "Voltar ao Cutso",
      back: "Voltar",
      secMcp: "Configurações MCP",
      not_found_title: "Página não encontrada",
      not_found_msg: "O endereço acessado não existe ou foi movido.",
      method_not_allowed_title: "Endpoint exclusivo para clientes MCP",
      method_not_allowed_msg: "Este endereço aceita apenas requisições POST automáticas durante a autenticação OAuth do ChatGPT ou Claude.",
      oauth_title: "Solicitação OAuth inválida",
      server_error_title: "Algo deu errado",
      server_error_msg: "Não foi possível processar esta solicitação no momento."
    },
    es: {
      home: "Volver a Cutso",
      back: "Volver",
      secMcp: "Configuración MCP",
      not_found_title: "Página no encontrada",
      not_found_msg: "La dirección solicitada no existe o fue movida.",
      method_not_allowed_title: "Endpoint exclusivo para clientes MCP",
      method_not_allowed_msg: "Esta dirección solo acepta solicitudes POST automáticas durante la autenticación OAuth de ChatGPT o Claude.",
      oauth_title: "Solicitud OAuth inválida",
      server_error_title: "Algo salió mal",
      server_error_msg: "No se pudo procesar esta solicitud en este momento."
    }
  }[lang];
  if (!i18n) return;
  document.documentElement.lang = lang === "pt" ? "pt-BR" : lang;
  var homeEl = document.getElementById("errHome");
  if (homeEl) homeEl.textContent = i18n.home;
  if (backBtn) backBtn.textContent = i18n.back;
  var kind = document.body.dataset.errorKind;
  var secEl = document.getElementById("errSec");
  if (secEl && kind === "method_not_allowed") secEl.textContent = i18n.secMcp;
  var titleEl = document.getElementById("errTitle");
  var msgEl = document.getElementById("errMsg");
  if (kind === "not_found" && titleEl && msgEl) {
    titleEl.textContent = i18n.not_found_title;
    msgEl.textContent = i18n.not_found_msg;
  } else if (kind === "method_not_allowed" && titleEl && msgEl) {
    titleEl.textContent = i18n.method_not_allowed_title;
    msgEl.textContent = i18n.method_not_allowed_msg;
  } else if (kind === "oauth" && titleEl) {
    titleEl.textContent = i18n.oauth_title;
  } else if (kind === "server_error" && titleEl && msgEl) {
    titleEl.textContent = i18n.server_error_title;
    msgEl.textContent = i18n.server_error_msg;
  }
})();
