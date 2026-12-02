(function () {
  var body = document.body;
  var ok = body.dataset.ok === "1";
  var provider = body.dataset.provider || "";
  var label = body.dataset.label || "";
  var error = body.dataset.error || "";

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

  var copy = {
    pt: {
      okTitle: "Conta conectada",
      okMsg: "Autorização concluída. Esta janela pode ser fechada.",
      errTitle: "Falha ao conectar",
      close: "Fechar janela",
    },
    es: {
      okTitle: "Cuenta conectada",
      okMsg: "Autorización completada. Ya puedes cerrar esta ventana.",
      errTitle: "Error al conectar",
      close: "Cerrar ventana",
    },
  }[lang];

  var closeBtn = document.getElementById("oauthCloseBtn");
  if (copy) {
    document.documentElement.lang = lang === "pt" ? "pt-BR" : lang;
    var titleEl = document.getElementById("oauthTitle");
    var msgEl = document.getElementById("oauthMsg");
    if (titleEl) titleEl.textContent = ok ? copy.okTitle : copy.errTitle;
    if (msgEl && ok) msgEl.textContent = copy.okMsg;
    if (closeBtn) closeBtn.textContent = copy.close;
  }

  if (closeBtn) {
    closeBtn.addEventListener("click", function () {
      window.close();
      if (!window.closed) window.location.href = "/#/accounts";
    });
  }

  if (window.opener && !window.opener.closed) {
    try {
      window.opener.postMessage(
        {
          type: "cutso:social-oauth",
          ok: ok,
          provider: provider,
          label: label,
          error: error,
        },
        window.location.origin
      );
    } catch (e) {
      // Ignore postMessage errors when opener is unavailable.
    }
    if (ok) {
      setTimeout(function () {
        window.close();
      }, 250);
    }
  }
})();
