// Web Push for the app (window.crPush), used from Dart. See sw.js for why it has its own scope.
'use strict';
(function () {
  var scope = new URL('push/', document.baseURI).href;

  function key(base64) {
    var padded = (base64 + '===='.slice((base64.length + 3) % 4)).replace(/-/g, '+').replace(/_/g, '/');
    var raw = atob(padded);
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  function same(a, b) {
    if (!a) return false;
    a = new Uint8Array(a);
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function activated(reg) {
    if (reg.active) return Promise.resolve(reg);
    var worker = reg.installing || reg.waiting;
    return new Promise(function (resolve) {
      worker.addEventListener('statechange', function () {
        if (worker.state === 'activated') resolve(reg);
      });
    });
  }

  window.crPush = {
    supported: function () {
      return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
    },
    /** Subscribes with the relay's key; resolves to the subscription as JSON. */
    subscribe: async function (publicKey) {
      var reg = await activated(await navigator.serviceWorker.register(scope + 'sw.js', { scope: scope }));
      var k = key(publicKey);
      var sub = await reg.pushManager.getSubscription();
      if (sub && !same(sub.options && sub.options.applicationServerKey, k)) {
        await sub.unsubscribe();
        sub = null;
      }
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: k });
      return JSON.stringify(sub.toJSON());
    },
    unsubscribe: async function () {
      var reg = await navigator.serviceWorker.getRegistration(scope);
      var sub = reg && await reg.pushManager.getSubscription();
      if (sub) await sub.unsubscribe();
    },
  };

  // A tapped notification opens its chat: from the worker while the app runs, or from #chat= at launch.
  var m = /^#chat=([a-z]+):(.+)$/.exec(window.location.hash);
  if (m) {
    window.crOpenChat = { source: decodeURIComponent(m[1]), chatId: decodeURIComponent(m[2]) };
    history.replaceState(null, '', window.location.pathname + window.location.search);
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', function (e) {
      if (e.data && e.data.type === 'cr-open-chat' && window.crOnOpenChat) window.crOnOpenChat(e.data.source, e.data.chatId);
    });
  }
})();
