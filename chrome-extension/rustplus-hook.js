// ScrapBox Rust+ 登录页 MAIN world 拦截脚本（document_start）
(() => {
  const SOURCE_TAG = 'scrapbox-rp-hook';

  /** 检测对象是否包含 Rust+ 凭证关键字段 */
  function isRustPlusPayload(obj) {
    if (!obj || typeof obj !== 'object') return false;
    const keys = Object.keys(obj);
    const hasToken = keys.some((k) => /^(token|authtoken|rustplus_auth_token|auth_token)$/i.test(k) && String(obj[k] || '').length >= 8);
    const hasSteamId = keys.some((k) => /^(steamid|playerid|steam_id)$/i.test(k) && /7656\d{13}/.test(String(obj[k] || '')));
    if (hasToken && hasSteamId) return true;

    for (const nestedKey of ['rust', 'data', 'auth', 'credentials', 'pairing']) {
      if (obj[nestedKey] && typeof obj[nestedKey] === 'object' && isRustPlusPayload(obj[nestedKey])) {
        return true;
      }
    }
    return false;
  }

  function inspectAndNotify(arg) {
    try {
      let rawStr = '';
      let parsed = null;
      if (typeof arg === 'string') {
        rawStr = arg.trim();
        if (!rawStr.startsWith('{')) return;
        parsed = JSON.parse(rawStr);
      } else if (arg && typeof arg === 'object') {
        parsed = arg;
        rawStr = JSON.stringify(arg);
      }
      if (parsed && isRustPlusPayload(parsed)) {
        window.postMessage(
          {
            source: SOURCE_TAG,
            payload: rawStr,
          },
          window.location.origin
        );
      }
    } catch {
      // 非 JSON 或格式异常时不干扰页面正常回调
    }
  }

  function wrapBridge(bridgeObj) {
    if (!bridgeObj || typeof bridgeObj !== 'object') return bridgeObj;
    const orig = typeof bridgeObj.postMessage === 'function' ? bridgeObj.postMessage.bind(bridgeObj) : null;
    if (orig && orig.__scrapboxWrapped) return bridgeObj;

    const wrapped = function postMessage(msg) {
      inspectAndNotify(msg);
      if (orig) {
        return orig(msg);
      }
      return undefined;
    };
    wrapped.__scrapboxWrapped = true;

    try {
      bridgeObj.postMessage = wrapped;
    } catch {
      // 忽略只读属性异常
    }
    return bridgeObj;
  }

  if (window.ReactNativeWebView && typeof window.ReactNativeWebView === 'object') {
    wrapBridge(window.ReactNativeWebView);
  } else {
    let internalBridge = {
      postMessage(msg) {
        inspectAndNotify(msg);
      },
    };
    internalBridge.postMessage.__scrapboxWrapped = true;

    try {
      Object.defineProperty(window, 'ReactNativeWebView', {
        configurable: true,
        enumerable: true,
        get() {
          return internalBridge;
        },
        set(nextVal) {
          internalBridge = wrapBridge(nextVal);
        },
      });
    } catch {
      window.ReactNativeWebView = internalBridge;
    }
  }
})();
