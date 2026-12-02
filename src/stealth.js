/**
 * 页面端指纹 / 反检测注入脚本。
 *
 * 设计要点：
 * 1. 整个脚本是一个普通函数，用 toString() 注入 —— 这样 node --check 能校验语法，
 *    也不会有模板字符串转义地狱。
 * 2. 所有被改写的原生方法/访问器都过 mask()：name、length、toString 都还原成 [native code]，
 *    避免「toString 一读就露」这类最廉价的判头。
 * 3. 每个覆盖项都以「真实浏览器同款接口对象」为原型（setPrototypeOf），
 *    让 instanceof 判断也成立。
 */

export function buildInitScript(fp) {
  const data = {
    seed: fp.seed,
    canvasSeed: fp.canvasSeed,
    audioSeed: fp.audioSeed,
    textSeed: fp.textSeed,
    ua: fp.ua,
    uaMajor: fp.uaMajor,
    fullVersion: fp.fullVersion,
    brands: fp.brands,
    uaPlatformJson: fp.uaPlatformJson,
    osVersion: fp.osVersion,
    architecture: fp.architecture,
    bitness: fp.bitness,
    platform: fp.platform,
    platformHeader: fp.platformHeader,
    vendorSub: '',
    appVersion: fp.ua.replace('Mozilla/', ''),
    languages: fp.languages,
    hardwareConcurrency: fp.hardwareConcurrency,
    deviceMemory: fp.deviceMemory,
    // maxTouchPoints / screen / outer / windowPos / dpr **故意不注入**：
    //   screen 与 window 几何是「同页一测就穿」的一组（matchMedia(device-width)、
    //   mousemove 的 screenX-clientX、outer-inner 空档），改一半等于自曝，改全部极难覆盖干净。
    //   真值本来就合法且信息量极低 —— 全部交给浏览器原生，见 fingerprint.js#detectNativeScreen。
    doNotTrack: fp.doNotTrack,
    pdfViewerEnabled: fp.pdfViewerEnabled,
    webgl: fp.webgl,
    // screen **只**给 headless 分支用（虚拟 800×600 → 对齐本机物理屏）。
    // 有头模式下页面里的 screen 就是真值，绝不覆盖。
    screen: fp.screen,
    connection: fp.connection,
    voices: fp.voices,
    devices: fp.devices,
    battery: fp.battery,
    notificationPermission: fp.notificationPermission
  };
  // WebRTC 治理开关：fingerprint.js 目前不产出该字段，页面端按「缺字段即启用」处理。
  // 这里做一次 JSON 往返：既剔除不可序列化的值，也避免未知结构把整段注入脚本带崩。
  let webrtc = null;
  try {
    if (fp.webrtc && typeof fp.webrtc === 'object') webrtc = JSON.parse(JSON.stringify(fp.webrtc));
  } catch {
    webrtc = null;
  }
  data.webrtc = webrtc;
  return `(${pageScript.toString()})(${JSON.stringify(data)});`;
}

function pageScript(FP) {
  'use strict';
  if (window.__SC_FP__) return;
  try {
    Object.defineProperty(window, '__SC_FP__', { value: FP.seed, enumerable: false, configurable: false });
  } catch (e) {}

  var patched = new WeakSet();
  var origToString = Function.prototype.toString;

  function mask(fn, name, len) {
    try {
      if (name) Object.defineProperty(fn, 'name', { value: name, configurable: true });
      if (typeof len === 'number') Object.defineProperty(fn, 'length', { value: len, configurable: true });
    } catch (e) {}
    try {
      patched.add(fn);
    } catch (e) {}
    return fn;
  }

  var toStringFn = function () {
    try {
      if (this && patched.has(this)) {
        var n = '';
        try {
          n = this.name || '';
        } catch (e) {}
        return 'function ' + n + '() { [native code] }';
      }
    } catch (e) {}
    return origToString.apply(this, arguments);
  };
  mask(toStringFn, 'toString', 0);
  Function.prototype.toString = toStringFn;

  function defGetter(obj, prop, value) {
    var g = mask(function () {
      return value;
    }, 'get ' + prop, 0);
    try {
      Object.defineProperty(obj, prop, { configurable: true, enumerable: true, get: g });
    } catch (e) {}
    return g;
  }

  function defGetterFn(obj, prop, fn, len) {
    mask(fn, 'get ' + prop, typeof len === 'number' ? len : 0);
    try {
      Object.defineProperty(obj, prop, { configurable: true, enumerable: true, get: fn });
    } catch (e) {}
    return fn;
  }

  function defMethod(obj, prop, fn, len) {
    mask(fn, prop, len);
    try {
      Object.defineProperty(obj, prop, { configurable: true, writable: true, value: fn });
    } catch (e) {}
    return fn;
  }

  function defValue(obj, prop, value, writable) {
    try {
      Object.defineProperty(obj, prop, { configurable: true, enumerable: true, writable: !!writable, value: value });
    } catch (e) {}
  }

  function hash32(seed, i) {
    var x = (seed ^ Math.imul(i | 0, 2654435761)) >>> 0;
    x ^= x >>> 15;
    x = Math.imul(x, 2246822507) >>> 0;
    x ^= x >>> 13;
    x = Math.imul(x, 3266489909) >>> 0;
    x ^= x >>> 16;
    return x >>> 0;
  }

  /* ================= 1. 自动化残留清理 ================= */
  try {
    Object.getOwnPropertyNames(window).forEach(function (k) {
      if (/^(cdc_|\$cdc_|__cdc|_Selenium|__webdriver|__playwright|__pw_|__nightmare|_phantom|callPhantom|domAutomation)/.test(k)) {
        try {
          delete window[k];
        } catch (e) {}
      }
    });
  } catch (e) {}

  /* ================= 2. navigator ================= */
  var nav = Navigator.prototype;
  defGetter(nav, 'webdriver', false);
  try {
    delete Object.getPrototypeOf(navigator).webdriver;
  } catch (e) {}
  defGetter(nav, 'platform', FP.platform);
  defGetter(nav, 'vendor', 'Google Inc.');
  defGetter(nav, 'vendorSub', '');
  defGetter(nav, 'productSub', '20030107');
  defGetter(nav, 'appName', 'Netscape');
  defGetter(nav, 'appCodeName', 'Mozilla');
  defGetter(nav, 'appVersion', FP.appVersion);
  defGetter(nav, 'oscpu', undefined);
  defGetter(nav, 'cpuClass', undefined);
  defGetter(nav, 'userAgent', FP.ua);
  defGetter(nav, 'language', FP.languages[0]);
  defGetter(nav, 'languages', Object.freeze(FP.languages.slice()));
  defGetter(nav, 'hardwareConcurrency', FP.hardwareConcurrency);
  defGetter(nav, 'deviceMemory', FP.deviceMemory);
  // maxTouchPoints 不再覆写：真机有触摸屏（本机原生 = 10）。
  // 伪造成 0 会与 (any-pointer: coarse) / (pointer: coarse) 两个媒体查询直接矛盾。
  defGetter(nav, 'doNotTrack', FP.doNotTrack);
  defGetter(nav, 'pdfViewerEnabled', FP.pdfViewerEnabled);
  defGetter(nav, 'cookieEnabled', true);
  defGetter(nav, 'onLine', true);
  defGetter(nav, 'webdriver', false);
  defMethod(nav, 'javaEnabled', function () {
    return false;
  }, 0);

  /* ---- userAgentData ---- */
  try {
    var UAD = window.NavigatorUAData && NavigatorUAData.prototype;
    if (UAD) {
      defGetter(
        UAD,
        'brands',
        FP.brands.map(function (b) {
          return { brand: b.brand, version: b.version };
        })
      );
      defGetter(UAD, 'platform', JSON.parse(FP.uaPlatformJson));
      defGetter(UAD, 'mobile', false);
      if (UAD.getHighEntropyValues) {
        var origGEHV = UAD.getHighEntropyValues;
        defMethod(
          UAD,
          'getHighEntropyValues',
          function (hints) {
            return origGEHV.call(this, hints).then(function (v) {
              var out = v || {};
              out.architecture = FP.architecture;
              out.bitness = FP.bitness;
              out.model = '';
              out.platformVersion = FP.osVersion;
              out.uaFullVersion = FP.fullVersion;
              out.wow64 = false;
              out.fullVersionList = FP.brands.map(function (b) {
                // b.fullVersion 是唯一可信来源（Chromium=完整版本 / GREASE=99.0.0.0 / 品牌=完整版本）。
                // 旧写法按品牌名判 GREASE，名字一改三项就全被填成引擎完整版本 —— 三项版本号一模一样，一眼假。
                return { brand: b.brand, version: b.fullVersion || b.version };
              });
              out.brands = FP.brands.map(function (b) {
                return { brand: b.brand, version: b.version };
              });
              out.mobile = false;
              out.platform = JSON.parse(FP.uaPlatformJson);
              return out;
            });
          },
          1
        );
      }
    }
  } catch (e) {}

  /* ---- plugins / mimeTypes ---- */
  try {
    var pdfNames = [
      'PDF Viewer',
      'Chrome PDF Viewer',
      'Chromium PDF Viewer',
      'Microsoft Edge PDF Viewer',
      'WebKit built-in PDF'
    ];
    var pluginObjs = pdfNames.map(function (name) {
      return {
        name: name,
        filename: 'internal-pdf-viewer',
        description: 'Portable Document Format',
        length: 1,
        0: {
          type: 'application/pdf',
          suffixes: 'pdf',
          description: 'Portable Document Format',
          enabledPlugin: null
        }
      };
    });
    pluginObjs.forEach(function (p) {
      try {
        if (window.Plugin) Object.setPrototypeOf(p, Plugin.prototype);
      } catch (e) {}
    });
    var pluginArr = {
      length: pluginObjs.length,
      item: mask(function (i) {
        return pluginObjs[i] || null;
      }, 'item', 1),
      namedItem: mask(function (n) {
        for (var i = 0; i < pluginObjs.length; i++) if (pluginObjs[i].name === n) return pluginObjs[i];
        return null;
      }, 'namedItem', 1),
      refresh: mask(function () {}, 'refresh', 0)
    };
    pluginObjs.forEach(function (p, i) {
      pluginArr[i] = p;
    });
    try {
      if (window.PluginArray) Object.setPrototypeOf(pluginArr, PluginArray.prototype);
    } catch (e) {}
    defGetter(nav, 'plugins', pluginArr);

    var mimes = [
      { type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format', enabledPlugin: pluginObjs[0] },
      { type: 'text/pdf', suffixes: 'pdf', description: 'Portable Document Format', enabledPlugin: pluginObjs[0] }
    ];
    var mimeArr = {
      length: mimes.length,
      item: mask(function (i) {
        return mimes[i] || null;
      }, 'item', 1),
      namedItem: mask(function (n) {
        for (var i = 0; i < mimes.length; i++) if (mimes[i].type === n) return mimes[i];
        return null;
      }, 'namedItem', 1)
    };
    mimes.forEach(function (m, i) {
      try {
        if (window.MimeType) Object.setPrototypeOf(m, MimeType.prototype);
      } catch (e) {}
      mimeArr[i] = m;
    });
    try {
      if (window.MimeTypeArray) Object.setPrototypeOf(mimeArr, MimeTypeArray.prototype);
    } catch (e) {}
    defGetter(nav, 'mimeTypes', mimeArr);
  } catch (e) {}

  /* ---- connection ---- */
  try {
    var conn = {
      effectiveType: FP.connection.effectiveType,
      rtt: FP.connection.rtt,
      downlink: FP.connection.downlink,
      downlinkMax: Infinity,
      saveData: false,
      type: 'wifi',
      onchange: null
    };
    conn.addEventListener = mask(function () {}, 'addEventListener', 2);
    conn.removeEventListener = mask(function () {}, 'removeEventListener', 2);
    conn.dispatchEvent = mask(function () {
      return true;
    }, 'dispatchEvent', 1);
    try {
      if (window.NetworkInformation) Object.setPrototypeOf(conn, NetworkInformation.prototype);
    } catch (e) {}
    defGetter(nav, 'connection', conn);
  } catch (e) {}

  /* ---- permissions ---- */
  try {
    var PERM = window.Permissions && Permissions.prototype;
    if (PERM && PERM.query) {
      var origQuery = PERM.query;
      var PROMPT_MAP = {
        notifications: 'prompt', // PermissionState 只有 granted/denied/prompt，别写成 Notification.permission 的 default
        geolocation: 'prompt',
        camera: 'prompt',
        microphone: 'prompt',
        midi: 'prompt',
        clipboard: 'prompt',
        'clipboard-read': 'prompt',
        'clipboard-write': 'granted',
        'persistent-storage': 'granted',
        'background-sync': 'granted',
        'payment-handler': 'granted',
        'accessibility-events': 'prompt',
        'window-management': 'prompt',
        'local-fonts': 'prompt'
      };
      defMethod(
        PERM,
        'query',
        function (desc) {
          var name = desc && desc.name;
          if (name && Object.prototype.hasOwnProperty.call(PROMPT_MAP, name)) {
            var st = {};
            try {
              if (window.PermissionStatus) Object.setPrototypeOf(st, PermissionStatus.prototype);
            } catch (e) {}
            defGetter(st, 'state', PROMPT_MAP[name]);
            defValue(st, 'onchange', null, true);
            defMethod(st, 'addEventListener', function () {}, 2);
            defMethod(st, 'removeEventListener', function () {}, 2);
            return Promise.resolve(st);
          }
          return origQuery.apply(this, arguments);
        },
        1
      );
    }
  } catch (e) {}

  /* ---- Notification.permission ---- */
  try {
    if (window.Notification) {
      defGetter(Notification, 'permission', FP.notificationPermission);
      try {
        defGetter(Notification.prototype, 'permission', FP.notificationPermission);
      } catch (e) {}
    }
  } catch (e) {}

  /* ---- 语音（headless 里是空数组） ---- */
  try {
    var SS = window.SpeechSynthesis && SpeechSynthesis.prototype;
    if (SS && SS.getVoices) {
      defMethod(
        SS,
        'getVoices',
        function () {
          return FP.voices.map(function (v) {
            var o = {
              voiceURI: v.voiceURI,
              name: v.name,
              lang: v.lang,
              localService: v.localService,
              default: v.default
            };
            try {
              if (window.SpeechSynthesisVoice) Object.setPrototypeOf(o, SpeechSynthesisVoice.prototype);
            } catch (e) {}
            return o;
          });
        },
        0
      );
    }
  } catch (e) {}

  /* ---- 媒体设备 ---- */
  try {
    var MD = window.MediaDevices && MediaDevices.prototype;
    if (MD && MD.enumerateDevices) {
      var origEnum = MD.enumerateDevices;
      defMethod(
        MD,
        'enumerateDevices',
        function () {
          var self = this;
          var args = arguments;
          return origEnum.apply(self, args).then(function (real) {
            if (real && real.length) return real;
            return FP.devices.map(function (d) {
              var o = { deviceId: d.deviceId, kind: d.kind, label: d.label, groupId: d.groupId };
              o.toJSON = mask(function () {
                return { deviceId: d.deviceId, kind: d.kind, label: d.label, groupId: d.groupId };
              }, 'toJSON', 0);
              try {
                if (window.MediaDeviceInfo) Object.setPrototypeOf(o, MediaDeviceInfo.prototype);
              } catch (e) {}
              return o;
            });
          });
        },
        0
      );
    }
  } catch (e) {}

  /* ---- 电池 ---- */
  try {
    if (navigator.getBattery) {
      var bat = null;
      defMethod(
        nav,
        'getBattery',
        function () {
          if (!bat) {
            bat = {};
            try {
              if (window.BatteryManager) Object.setPrototypeOf(bat, BatteryManager.prototype);
            } catch (e) {}
            defGetter(bat, 'charging', FP.battery.charging);
            defGetter(bat, 'chargingTime', FP.battery.chargingTime);
            defGetter(bat, 'dischargingTime', FP.battery.dischargingTime);
            defGetter(bat, 'level', FP.battery.level);
            defValue(bat, 'onchargingchange', null, true);
            defValue(bat, 'onlevelchange', null, true);
            defMethod(bat, 'addEventListener', function () {}, 2);
            defMethod(bat, 'removeEventListener', function () {}, 2);
          }
          return Promise.resolve(bat);
        },
        0
      );
    }
  } catch (e) {}

  /* ================= 3. screen / window ================= *
   * 这一组**默认整组不注入**（有头模式下 screen 就是真实物理屏，媒体查询 / screenX /
   * outer-inner 三处全部自动自洽）。唯一例外是下面那个 headless 分支。
   *
   * 旧实现把 screen.width/height/availHeight、outerWidth/Height、screenX/Y、devicePixelRatio
   * 全改成画像里的假值，结果是同一页里三处互相打架：
   *   1. screen.width=1440，但 matchMedia('(min-device-width:1920px)')=true
   *      （媒体查询走原生实现，改 Screen 对象的属性根本管不到它）；
   *   2. window.screenX=0，但真实 mousemove 的 (screenX-clientX)=96 —— 一条事件就反推出窗口偏移；
   *   3. outerHeight 改成 innerHeight+240，而真实 Chrome UI 只占 151px。
   * creepjs 直接把 (1) 的两行打印在同一屏上。
   *
   * 结论：这一组的伪造收益≈0（1920×1080 是最常见组合），自证成本极高 ⇒ 有头时全部用真值。
   *     fingerprint.js 的 fp.screen / fp.viewport / fp.outer 仍照实产出，供审计与 --window-size 使用。
   * ------------------------------------------------------------------ */

  /* ---- headless 例外：虚拟屏 → 对齐到真实物理屏 ---- *
   * 无头 Chromium 没有物理屏，screen 报的是虚拟的 800×600（一个现实中不存在的屏）。
   * 这种情况下「真实值」反而应该是本机物理屏（fp.screen），所以只在这里补 screen / dpr。
   * 有头模式永远不会进这个分支（真实屏 ≥1024 宽），也就永远不会覆盖真值。
   * 注意：headless 里 matchMedia('(device-width:…)') 仍走原生（800×600），
   *       所以无头实例本来就不适合跑检测站 —— 这是无头模式的固有缺陷，不是这里能修的。 */
  try {
    if (window.screen && window.screen.width < 1024 && window.screen.height < 1024 && FP.screen) {
      var scr = window.screen;
      defGetter(scr, 'width', FP.screen.width);
      defGetter(scr, 'height', FP.screen.height);
      defGetter(scr, 'availWidth', FP.screen.availWidth);
      defGetter(scr, 'availHeight', FP.screen.availHeight);
      defGetter(scr, 'colorDepth', FP.screen.colorDepth);
      defGetter(scr, 'pixelDepth', FP.screen.pixelDepth);
    }
  } catch (e) {}

  /* ---- matchMedia 一致性（只修「与注入值相关、且原生可能摇摆」的几项）---- *
   * 注意：(any-pointer: coarse) 与 (pointer: coarse) 由**真实硬件**决定（本机触摸屏 → coarse=true），
   * 这里绝不能把它们钉死成 false，否则就是拿假值覆盖真值、又制造一组新的自证矛盾。 */
  try {
    var origMM = window.matchMedia;
    var MM_FIX = {
      '(prefers-color-scheme: dark)': false,
      '(prefers-color-scheme: light)': true,
      '(prefers-reduced-motion: reduce)': false,
      '(prefers-reduced-motion: no-preference)': true,
      '(prefers-contrast: more)': false,
      '(prefers-contrast: no-preference)': true,
      '(forced-colors: active)': false,
      '(inverted-colors: inverted)': false,
      '(display-mode: browser)': true
    };
    defMethod(
      window,
      'matchMedia',
      function (q) {
        var mql = origMM.call(window, q);
        var key = String(q).replace(/\s+/g, ' ').trim().toLowerCase();
        if (Object.prototype.hasOwnProperty.call(MM_FIX, key)) {
          defGetter(mql, 'matches', MM_FIX[key]);
        }
        return mql;
      },
      1
    );
  } catch (e) {}

  /* ================= 4. window.chrome ================= */
  try {
    var chromeObj = window.chrome;
    if (!chromeObj) {
      chromeObj = {};
      defValue(window, 'chrome', chromeObj, true);
    }
    if (!chromeObj.app) {
      defValue(chromeObj, 'app', {
        isInstalled: false,
        InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
        RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' }
      }, true);
    }
    if (!chromeObj.csi) {
      defValue(chromeObj, 'csi', mask(function () {
        return { onloadT: Date.now(), startE: Date.now() - 1200, pageT: performance.now(), tran: 15 };
      }, 'csi', 0), true);
    }
    if (!chromeObj.loadTimes) {
      defValue(chromeObj, 'loadTimes', mask(function () {
        var t = (Date.now() - performance.now()) / 1000;
        return {
          requestTime: t,
          startLoadTime: t + 0.02,
          commitLoadTime: t + 0.18,
          finishDocumentLoadTime: t + 0.42,
          finishLoadTime: t + 0.66,
          firstPaintTime: t + 0.35,
          navigationType: 'Other',
          wasFetchedViaSpdy: true,
          wasNpnNegotiated: true,
          npnNegotiatedProtocol: 'h2',
          wasAlternateProtocolAvailable: false,
          connectionInfo: 'h2'
        };
      }, 'loadTimes', 0), true);
    }
    // chrome.runtime **必须不存在**（0 扩展的普通页面里原生就没有它）。
    // 旧实现主动造了一个 id:undefined 的 runtime —— 那是任何真实 Chrome 都不会出现的状态，
    // 比 navigator.webdriver 硬得多的判头（有扩展时 id 是字符串）。
    // 只删 runtime，不动 loadTimes / csi / app（那三个是本机真正的原生对象）。
    try {
      if (chromeObj.runtime && chromeObj.runtime.id === undefined) delete chromeObj.runtime;
    } catch (e) {}
  } catch (e) {}

  /* ================= 5. WebGL ================= */
  function glOverride(p) {
    var W = FP.webgl;
    switch (p) {
      case 37445:
        return W.vendor;
      case 37446:
        return W.renderer;
      case 3379:
        return W.maxTextureSize; // MAX_TEXTURE_SIZE
      case 3386:
        return new Int32Array(W.maxViewport); // MAX_VIEWPORT_DIMS
      case 34921:
        return W.maxVertexAttribs; // MAX_VERTEX_ATTRIBS
      case 36347:
        return W.maxVertexUniformVectors; // MAX_VERTEX_UNIFORM_VECTORS
      case 36348:
        return W.maxVaryingVectors; // MAX_VARYING_VECTORS (WebGL1)
      case 36349:
        return W.maxFragmentUniformVectors; // MAX_FRAGMENT_UNIFORM_VECTORS
      case 35660:
        return W.maxVertexTextureImageUnits;
      case 34930:
        return W.maxTextureImageUnits;
      case 35661:
        return W.maxCombinedTextureImageUnits;
      case 34076:
        return W.maxCubeMapTextureSize;
      case 34024:
        return W.maxRenderbufferSize;
      case 33901:
        return new Float32Array(W.aliasedPointSizeRange);
      case 33902:
        return new Float32Array(W.aliasedLineWidthRange);
      case 36063:
        return 8; // MAX_COLOR_ATTACHMENTS
      case 34852:
        return 8; // MAX_DRAW_BUFFERS
      case 35071:
        return 2048; // MAX_ARRAY_TEXTURE_LAYERS
      case 32883:
        return 2048; // MAX_3D_TEXTURE_SIZE
      default:
        return undefined;
    }
  }

  function glPatch(proto, isGL2) {
    if (!proto) return;
    if (proto.getParameter) {
      var origGP = proto.getParameter;
      defMethod(
        proto,
        'getParameter',
        function (p) {
          var nativeVal = origGP.apply(this, arguments);
          var mine = glOverride(p);
          if (mine === undefined) return nativeVal;
          // 原生返回 null 说明该 pname 在此上下文不存在，保持 null 才自洽
          if ((nativeVal === null || nativeVal === undefined) && p !== 37445 && p !== 37446) return nativeVal;
          return mine;
        },
        1
      );
    }
    if (proto.getSupportedExtensions) {
      defMethod(
        proto,
        'getSupportedExtensions',
        function () {
          return FP.webgl.extensions.slice();
        },
        0
      );
    }
    if (proto.getShaderPrecisionFormat) {
      defMethod(
        proto,
        'getShaderPrecisionFormat',
        function (shaderType, precisionType) {
          var isVertex = shaderType === 35633;
          var isInt = precisionType === 36339 || precisionType === 36340 || precisionType === 36341;
          var arr;
          if (isInt) {
            arr = [31, 31, 0]; // HIGH/MEDIUM/LOW_INT：整数精度固定
          } else if (isVertex) {
            arr = FP.webgl.shaderPrecision.vertex;
          } else {
            var idx = precisionType === 36336 ? 0 : precisionType === 36337 ? 1 : 2;
            arr = FP.webgl.shaderPrecision.fragment[idx];
          }
          var o = { rangeMin: arr[0], rangeMax: arr[1], precision: arr[2] };
          try {
            if (window.WebGLShaderPrecisionFormat) Object.setPrototypeOf(o, WebGLShaderPrecisionFormat.prototype);
          } catch (e) {}
          return o;
        },
        2
      );
    }
  }

  /* WebGL 伪装默认关闭：worker 里的 OffscreenCanvas 拿到的是真实 GPU，
     主世界改了就是给风控送「主世界/Worker 不一致」这个铁证。
     需要人手一套显卡时把 settings.fingerprint.webglSpoof 置 true。 */
  try {
    if (FP.webgl && FP.webgl.spoof) {
      glPatch(window.WebGLRenderingContext && WebGLRenderingContext.prototype, false);
      glPatch(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype, true);
    }
  } catch (e) {}

  /* ================= 6. Canvas ================= */
  /* 关键设计：不做像素级噪声。噪声会被 creepjs 读成 "rgba noise"（自证在伪装），
     而且 getImageData 与 toDataURL 两条读回路径会互相矛盾。
     改为在「绘制层」做亚像素扰动：文字落笔位置按画像种子偏移 ±0.04px，
     两条读回路径读的是同一张位图，天然一致，肉眼与像素统计都看不出来。 */
  try {
    var C2D = window.CanvasRenderingContext2D && CanvasRenderingContext2D.prototype;
    if (C2D && C2D.fillText) {
      var offX = ((hash32(FP.canvasSeed, 1) % 71) - 35) / 100;
      var offY = ((hash32(FP.canvasSeed, 2) % 71) - 35) / 100;

      ['fillText', 'strokeText'].forEach(function (m) {
        if (!C2D[m]) return;
        var orig = C2D[m];
        defMethod(
          C2D,
          m,
          function () {
            var drew = false;
            try {
              this.save();
              this.translate(offX, offY);
              drew = true;
            } catch (e) {}
            var r;
            try {
              r = orig.apply(this, arguments);
            } finally {
              if (drew) {
                try {
                  this.restore();
                } catch (e) {}
              }
            }
            return r;
          },
          4
        );
      });
    }

    /* 字宽也带上画像差异：±0.005px，低于像素分辨率，不影响排版 */
    if (C2D && C2D.measureText) {
      var origMT = C2D.measureText;
      defMethod(
        C2D,
        'measureText',
        function (t) {
          var m = origMT.apply(this, arguments);
          try {
            var s = String(t);
            var h = hash32(FP.textSeed, s.length * 131 + (s.charCodeAt(0) || 0) + (s.charCodeAt(s.length - 1) || 0));
            var delta = ((h % 2000) - 1000) / 200000;
            var w = m.width;
            defGetter(m, 'width', w + delta);
          } catch (e) {}
          return m;
        },
        1
      );
    }
  } catch (e) {}

  /* OffscreenCanvas 的字宽同样处理（它不走 CanvasRenderingContext2D） */
  try {
    var OCR = window.OffscreenCanvasRenderingContext2D && OffscreenCanvasRenderingContext2D.prototype;
    if (OCR && OCR.fillText) {
      var offX2 = ((hash32(FP.canvasSeed, 1) % 71) - 35) / 100;
      var offY2 = ((hash32(FP.canvasSeed, 2) % 71) - 35) / 100;
      ['fillText', 'strokeText'].forEach(function (m) {
        if (!OCR[m]) return;
        var orig = OCR[m];
        defMethod(
          OCR,
          m,
          function () {
            var drew = false;
            try {
              this.save();
              this.translate(offX2, offY2);
              drew = true;
            } catch (e) {}
            var r;
            try {
              r = orig.apply(this, arguments);
            } finally {
              if (drew) {
                try {
                  this.restore();
                } catch (e) {}
              }
            }
            return r;
          },
          4
        );
      });
    }
  } catch (e) {}

  /* ================= 7. Audio ================= */
  try {
    var AN = window.AnalyserNode && AnalyserNode.prototype;
    if (AN && AN.getFloatFrequencyData) {
      var origGF = AN.getFloatFrequencyData;
      defMethod(
        AN,
        'getFloatFrequencyData',
        function (arr) {
          var r = origGF.apply(this, arguments);
          try {
            for (var i = 0; i < arr.length; i += 41) {
              var v = arr[i];
              if (isFinite(v)) arr[i] = v + (hash32(FP.audioSeed, i) & 1 ? 0.0001 : -0.0001);
            }
          } catch (e) {}
          return r;
        },
        1
      );
    }
    if (AN && AN.getByteFrequencyData) {
      var origGB = AN.getByteFrequencyData;
      defMethod(
        AN,
        'getByteFrequencyData',
        function (arr) {
          var r = origGB.apply(this, arguments);
          try {
            for (var i = 0; i < arr.length; i += 53) {
              if (hash32(FP.audioSeed, i + 3) & 1) arr[i] = (arr[i] + 1) & 255;
            }
          } catch (e) {}
          return r;
        },
        1
      );
    }
  } catch (e) {}

  try {
    var AB = window.AudioBuffer && AudioBuffer.prototype;
    if (AB && AB.getChannelData) {
      var origGCD = AB.getChannelData;
      var touched = new WeakSet();
      defMethod(
        AB,
        'getChannelData',
        function () {
          var arr = origGCD.apply(this, arguments);
          try {
            if (!touched.has(this)) {
              touched.add(this);
              for (var i = 0; i < arr.length; i += 997) {
                arr[i] = arr[i] + (hash32(FP.audioSeed, i) & 1 ? 1e-7 : -1e-7);
              }
            }
          } catch (e) {}
          return arr;
        },
        1
      );
    }
  } catch (e) {}

  /* ================= 8. WebRTC：改写真实出口 IP（host / srflx / relay / getStats 全覆盖） ================= */
  /*
   * 泄露面一共四处，少补一处等于没补：
   *   a) 候选串本身（candidate: / a=candidate:）：host 走 mDNS 已被隐藏，srflx / relay 直接带公网 IP；
   *   b) RTCIceCandidate 对象：address / relatedAddress / url 是同一份数据的第二套出口；
   *   c) SDP：createOffer / createAnswer / localDescription / setLocalDescription；
   *   d) getStats()：local-candidate / remote-candidate / candidate-pair 的 address / ip / relatedAddress / url。
   *
   * 策略是「改写」而不是「删行」：把 host 类候选整行删掉会让 m-line 与 candidate 对不上，
   * 结构不自洽比泄露本身更像判头。IP 统一改写到 192.0.2.0/24（RFC 5737 TEST-NET-1，文档保留段，
   * 真实链路上不可能出现），foundation / 端口 / 组件 / 传输协议 / generation / ufrag 原样保留；
   * 同一个原始 IP 在候选串与 getStats 里映射到同一个假地址，两个出口互相自洽。
   *
   * 不强制 iceTransportPolicy:'relay'：那会让所有普通 WebRTC 站点（视频会议、网页语音）直接连不上，
   * 属于把指纹问题换成可用性问题。只有调用方自己传 relay、或 FP.webrtc.transportPolicy==='relay'
   * 显式打开时才走 relay。
   */
  var WR = null;
  try {
    if (FP && FP.webrtc && typeof FP.webrtc === 'object') WR = FP.webrtc; /* fingerprint.js 暂不产出该字段：缺字段即启用 */
  } catch (e) {}
  if (!WR) WR = {};
  var WR_ON = WR.enabled !== false;
  var WR_V4 = typeof WR.v4Prefix === 'string' && /^\d{1,3}\.\d{1,3}\.\d{1,3}\.$/.test(WR.v4Prefix) ? WR.v4Prefix : '192.0.2.';
  var WR_KEEP_ICE = WR.iceServers === 'keep';
  var WR_FORCE_RELAY = WR.transportPolicy === 'relay';
  var WR_ORIG_IC = window.RTCIceCandidate || null;

  function wrHash(s) {
    var h = 2166136261;
    var str = String(s);
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
  }

  var WR_RE_V4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
  var WR_RE_V4_G = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})/g;
  var WR_RE_V6 = /^[0-9a-fA-F:]+$/;

  function wrIsV4(s) {
    return typeof s === 'string' && WR_RE_V4.test(s);
  }

  function wrIsV6(s) {
    if (typeof s !== 'string' || s.length < 3 || s.indexOf(':') < 1) return false;
    if (!WR_RE_V6.test(s)) return false;
    if (s.indexOf('.') >= 0) return false;
    return s.split(':').length - 1 >= 2;
  }

  /* 同一原始地址恒定映射到同一假地址（候选串 / relatedAddress / getStats 三处一致） */
  function wrFakeV4(ip) {
    try {
      var m = WR_RE_V4.exec(ip);
      if (!m) return ip;
      var o1 = +m[1];
      var o2 = +m[2];
      var o3 = +m[3];
      var o4 = +m[4];
      if (o1 > 255 || o2 > 255 || o3 > 255 || o4 > 255) return ip;
      if (o1 === 0 && o2 === 0 && o3 === 0 && o4 === 0) return ip; /* 未指定地址：本来就不是泄露 */
      if (o1 === 127) return ip; /* 回环：真实 Chrome 的 o= 行也长这样，保留更自然 */
      if (ip.indexOf(WR_V4) === 0) return ip; /* 已经是假地址，幂等 */
      var n = (wrHash(String(FP.seed) + '|webrtc|' + ip) % 254) + 1;
      return WR_V4 + n;
    } catch (e) {
      return ip;
    }
  }

  function wrFakeV6(ip) {
    try {
      if (!wrIsV6(ip)) return ip;
      if (ip === '::' || ip === '::1') return ip;
      var lower = ip.toLowerCase();
      if (lower.indexOf('2001:db8::') === 0) return ip; /* 已是 RFC 3849 文档段 */
      var n = (wrHash(String(FP.seed) + '|webrtc6|' + lower) % 65535) + 1;
      return '2001:db8::' + n.toString(16);
    } catch (e) {
      return ip;
    }
  }

  function wrFakeAddr(a) {
    if (typeof a !== 'string' || !a) return a;
    if (wrIsV4(a)) return wrFakeV4(a);
    if (wrIsV6(a)) return wrFakeV6(a);
    return a; /* mDNS 主机名（*.local）、域名、空串一律不动 */
  }

  /* 候选串：candidate:<foundation> <comp> <proto> <prio> <addr> <port> typ <type> raddr <addr> rport <port> ... */
  function wrCandidate(line) {
    var s = typeof line === 'string' ? line : String(line || '');
    if (!s) return s;
    var parts = s.split(' ');
    for (var i = 1; i < parts.length; i++) {
      /* 从 1 开始：第 0 段是 candidate:<foundation>，foundation 必须原样保留 */
      var t = parts[i];
      if (!t) continue;
      if (wrIsV4(t)) parts[i] = wrFakeV4(t);
      else if (wrIsV6(t)) parts[i] = wrFakeV6(t);
    }
    return parts.join(' ');
  }

  function wrV4InText(s) {
    return String(s).replace(WR_RE_V4_G, function (m, a, b, c, d) {
      if (+a > 255 || +b > 255 || +c > 255 || +d > 255) return m;
      return wrFakeV4(m);
    });
  }

  /* 只处理 o= / c= 行里 "IN IP6 <addr>" 的地址；不碰 a=fingerprint 这类纯十六进制分组 */
  function wrV6InLine(s) {
    var parts = String(s).split(' ');
    for (var i = 0; i < parts.length - 1; i++) {
      if (parts[i] === 'IP6') {
        parts[i + 1] = wrFakeV6(parts[i + 1]);
        i++;
      }
    }
    return parts.join(' ');
  }

  function wrSdp(sdp) {
    try {
      var text = String(sdp);
      if (!text) return sdp;
      var sep = text.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
      var lines = text.split(sep);
      for (var i = 0; i < lines.length; i++) {
        var ln = lines[i];
        if (ln.indexOf('a=candidate:') === 0 || ln.indexOf('candidate:') === 0) lines[i] = wrCandidate(ln);
        else if (ln.indexOf('o=') === 0 || ln.indexOf('c=') === 0) lines[i] = wrV6InLine(wrV4InText(ln));
        else lines[i] = wrV4InText(ln); /* a=local-ip / a=remote-candidates 等：只改 IP，一行都不删 */
      }
      return lines.join(sep);
    } catch (e) {
      return sdp;
    }
  }

  function wrCloneStats(v) {
    var out = {};
    try {
      out = Object.create(Object.getPrototypeOf(v) || Object.prototype);
    } catch (e) {
      out = {};
    }
    try {
      var ks = Object.keys(v);
      for (var i = 0; i < ks.length; i++) {
        try {
          out[ks[i]] = v[ks[i]];
        } catch (e2) {}
      }
    } catch (e3) {}
    return out;
  }

  function wrStatsEntry(v) {
    try {
      if (!v || typeof v !== 'object') return v;
      var out = null;
      var a1 = wrFakeAddr(v.address);
      if (typeof v.address === 'string' && a1 !== v.address) {
        out = out || wrCloneStats(v);
        out.address = a1;
      }
      var a2 = wrFakeAddr(v.ip);
      if (typeof v.ip === 'string' && a2 !== v.ip) {
        out = out || wrCloneStats(v);
        out.ip = a2;
      }
      var a3 = wrFakeAddr(v.relatedAddress);
      if (typeof v.relatedAddress === 'string' && a3 !== v.relatedAddress) {
        out = out || wrCloneStats(v);
        out.relatedAddress = a3;
      }
      var a4 = wrFakeAddr(v.hostCandidate);
      if (typeof v.hostCandidate === 'string' && a4 !== v.hostCandidate) {
        out = out || wrCloneStats(v);
        out.hostCandidate = a4;
      }
      if (typeof v.url === 'string' && v.url) {
        var u2 = wrV4InText(v.url);
        if (u2 !== v.url) {
          out = out || wrCloneStats(v);
          out.url = u2;
        }
      }
      /* port / protocol / foundation / priority 属于 ICE 一致性，保持原值 */
      return out || v;
    } catch (e) {
      return v;
    }
  }

  /* getStats() 返回 RTCStatsReport（maplike）：用 Proxy 保持 instanceof / Symbol.toStringTag 不变 */
  function wrReport(rep) {
    try {
      if (!rep || typeof rep !== 'object') return rep;
      if (typeof Proxy !== 'function' || typeof Map !== 'function') return rep;
      var cleaned = new Map();
      if (typeof rep.forEach === 'function') {
        rep.forEach(function (v, k) {
          cleaned.set(k, wrStatsEntry(v));
        });
      } else if (typeof Symbol === 'function' && typeof rep[Symbol.iterator] === 'function') {
        var it = rep[Symbol.iterator]();
        var step = it.next();
        while (!step.done) {
          cleaned.set(step.value[0], wrStatsEntry(step.value[1]));
          step = it.next();
        }
      }
      var facade = {};
      var proxy = null;
      facade.get = mask(function (k) {
        return cleaned.has(k) ? cleaned.get(k) : undefined;
      }, 'get', 1);
      facade.has = mask(function (k) {
        return cleaned.has(k);
      }, 'has', 1);
      facade.forEach = mask(function (cb, thisArg) {
        var self = thisArg === undefined ? proxy : thisArg;
        cleaned.forEach(function (v, k) {
          cb.call(self, v, k, proxy);
        });
      }, 'forEach', 1);
      facade.keys = mask(function () {
        return cleaned.keys();
      }, 'keys', 0);
      facade.values = mask(function () {
        return cleaned.values();
      }, 'values', 0);
      facade.entries = mask(function () {
        return cleaned.entries();
      }, 'entries', 0);
      proxy = new Proxy(rep, {
        get: function (t, p) {
          try {
            if (p === 'size') return cleaned.size;
            if (typeof Symbol === 'function' && p === Symbol.iterator) return facade.entries;
            if (typeof p === 'string' && Object.prototype.hasOwnProperty.call(facade, p)) return facade[p];
            var val = t[p];
            return typeof val === 'function' ? val.bind(t) : val;
          } catch (e) {
            return undefined;
          }
        }
      });
      return proxy;
    } catch (e) {
      return rep;
    }
  }

  function wrPatchGetStats(proto) {
    try {
      if (!proto || typeof proto.getStats !== 'function') return;
      var og = proto.getStats;
      defMethod(
        proto,
        'getStats',
        function () {
          var p = og.apply(this, arguments);
          if (!p || typeof p.then !== 'function') return p;
          return p.then(function (rep) {
            try {
              return wrReport(rep);
            } catch (e) {
              return rep;
            }
          });
        },
        0
      );
    } catch (e) {}
  }

  /* RTCIceCandidate 对象级清洗：优先用原生构造函数重造，address/relatedAddress/toJSON 由候选串派生，天然自洽 */
  function wrCandidateObj(c) {
    try {
      if (!c || typeof c !== 'object') return c;
      var text = typeof c.candidate === 'string' ? c.candidate : '';
      var newText = wrCandidate(text);
      var addr = typeof c.address === 'string' ? wrFakeAddr(c.address) : c.address;
      var raddr = typeof c.relatedAddress === 'string' ? wrFakeAddr(c.relatedAddress) : c.relatedAddress;
      var legacyIp = typeof c.ip === 'string' ? wrFakeAddr(c.ip) : c.ip;
      var url = typeof c.url === 'string' ? wrV4InText(c.url) : c.url;
      if (newText === text && addr === c.address && raddr === c.relatedAddress && legacyIp === c.ip && url === c.url) return c;
      var out = null;
      if (WR_ORIG_IC) {
        try {
          out = new WR_ORIG_IC({
            candidate: newText,
            sdpMid: c.sdpMid === undefined ? null : c.sdpMid,
            sdpMLineIndex: c.sdpMLineIndex === undefined ? null : c.sdpMLineIndex,
            usernameFragment: c.usernameFragment === undefined ? null : c.usernameFragment
          });
        } catch (e) {
          out = null;
        }
      }
      if (!out) {
        out = c;
        try {
          Object.defineProperty(out, 'candidate', { value: newText, configurable: true, enumerable: true });
          if (typeof addr === 'string') Object.defineProperty(out, 'address', { value: addr, configurable: true, enumerable: true });
          if (typeof raddr === 'string') Object.defineProperty(out, 'relatedAddress', { value: raddr, configurable: true, enumerable: true });
          if (typeof legacyIp === 'string') Object.defineProperty(out, 'ip', { value: legacyIp, configurable: true, enumerable: true });
          if (typeof url === 'string') Object.defineProperty(out, 'url', { value: url, configurable: true, enumerable: true });
          Object.defineProperty(out, 'toJSON', {
            configurable: true,
            writable: true,
            value: mask(function () {
              return {
                candidate: newText,
                sdpMid: c.sdpMid,
                sdpMLineIndex: c.sdpMLineIndex,
                usernameFragment: c.usernameFragment
              };
            }, 'toJSON', 0)
          });
        } catch (e2) {}
      }
      return out;
    } catch (e) {
      return c;
    }
  }

  function wrEvent(ev) {
    try {
      if (!ev) return ev;
      var c = null;
      try {
        c = ev.candidate;
      } catch (e) {}
      if (c) {
        try {
          Object.defineProperty(ev, 'candidate', { value: wrCandidateObj(c), configurable: true, enumerable: true });
        } catch (e2) {}
      }
      if (typeof ev.address === 'string') {
        try {
          Object.defineProperty(ev, 'address', { value: wrFakeAddr(ev.address), configurable: true, enumerable: true });
        } catch (e3) {}
      }
      if (typeof ev.hostCandidate === 'string') {
        try {
          Object.defineProperty(ev, 'hostCandidate', { value: wrFakeAddr(ev.hostCandidate), configurable: true, enumerable: true });
        } catch (e4) {}
      }
      return ev;
    } catch (e) {
      return ev;
    }
  }

  function wrDescription(v) {
    try {
      if (!v || typeof v.sdp !== 'string') return v;
      var sdp = wrSdp(v.sdp);
      if (sdp === v.sdp) return v;
      var C = window.RTCSessionDescription;
      if (typeof C === 'function') {
        try {
          return new C({ type: v.type, sdp: sdp });
        } catch (e) {}
      }
      try {
        Object.defineProperty(v, 'sdp', { value: sdp, configurable: true, enumerable: true });
      } catch (e2) {}
      return v;
    } catch (e) {
      return v;
    }
  }

  /* ---- 装配：SDP / 事件 / getStats / 构造函数 四路一起收 ---- */
  if (WR_ON) {
    try {
      var PCP = window.RTCPeerConnection && window.RTCPeerConnection.prototype;
      if (PCP) {
        /* a) SDP 出口 */
        ['createOffer', 'createAnswer'].forEach(function (m) {
          if (typeof PCP[m] !== 'function') return;
          var orig = PCP[m];
          defMethod(
            PCP,
            m,
            function () {
              var res = orig.apply(this, arguments);
              if (res && typeof res.then === 'function') {
                return res.then(function (d) {
                  try {
                    if (d && typeof d.sdp === 'string') {
                      var clean = wrSdp(d.sdp);
                      /* RTCSessionDescription.sdp 只有 getter，strict 下赋值会抛；必须重造对象 */
                      if (clean !== d.sdp) {
                        var C = window.RTCSessionDescription;
                        if (typeof C === 'function') return new C({ type: d.type, sdp: clean });
                        return { type: d.type, sdp: clean };
                      }
                    }
                  } catch (e) {}
                  return d;
                });
              }
              return res;
            },
            1
          );
        });

        if (typeof PCP.setLocalDescription === 'function') {
          var origSLD = PCP.setLocalDescription;
          defMethod(
            PCP,
            'setLocalDescription',
            function (desc) {
              var d = desc;
              try {
                if (d && typeof d === 'object' && typeof d.sdp === 'string') {
                  d = { type: d.type, sdp: wrSdp(d.sdp) };
                }
              } catch (e) {
                d = desc;
              }
              return origSLD.call(this, d);
            },
            1
          );
        }

        ['localDescription', 'currentLocalDescription', 'pendingLocalDescription', 'remoteDescription'].forEach(function (p) {
          try {
            var od = Object.getOwnPropertyDescriptor(PCP, p);
            if (!od || typeof od.get !== 'function') return;
            var og = od.get;
            defGetterFn(
              PCP,
              p,
              function () {
                return wrDescription(og.call(this));
              },
              0
            );
          } catch (e) {}
        });

        /* b) icecandidate 事件：onicecandidate 属性 + addEventListener 两条路径都要过 wrEvent */
        var wrHandlers = null;
        try {
          wrHandlers = new WeakMap();
        } catch (e) {}
        if (wrHandlers) {
          try {
            var ond = Object.getOwnPropertyDescriptor(PCP, 'onicecandidate');
            if (ond && typeof ond.get === 'function' && typeof ond.set === 'function') {
              var ogGet = ond.get;
              var ogSet = ond.set;
              Object.defineProperty(PCP, 'onicecandidate', {
                configurable: true,
                enumerable: !!ond.enumerable,
                get: mask(function () {
                  return wrHandlers.has(this) ? wrHandlers.get(this) : ogGet.call(this);
                }, 'get onicecandidate', 0),
                set: mask(function (fn) {
                  var wrapped = null;
                  if (typeof fn === 'function') {
                    wrHandlers.set(this, fn);
                    wrapped = mask(function (ev) {
                      return fn.call(this, wrEvent(ev));
                    }, 'onicecandidate', 1);
                  } else {
                    try {
                      wrHandlers.delete(this);
                    } catch (e) {}
                  }
                  return ogSet.call(this, wrapped);
                }, 'set onicecandidate', 1)
              });
            }
          } catch (e) {}

          try {
            var ogAEL = PCP.addEventListener;
            var ogREL = PCP.removeEventListener;
            var wrListeners = new WeakMap();
            if (typeof ogAEL === 'function') {
              defMethod(
                PCP,
                'addEventListener',
                function (type, fn, opt) {
                  try {
                    if (type === 'icecandidate' && typeof fn === 'function') {
                      var wrapped = wrListeners.get(fn);
                      if (!wrapped) {
                        wrapped = mask(function (ev) {
                          return fn.call(this, wrEvent(ev));
                        }, 'onicecandidate', 1);
                        wrListeners.set(fn, wrapped);
                      }
                      return ogAEL.call(this, type, wrapped, opt);
                    }
                  } catch (e) {}
                  return ogAEL.apply(this, arguments);
                },
                2
              );
            }
            if (typeof ogREL === 'function') {
              defMethod(
                PCP,
                'removeEventListener',
                function (type, fn, opt) {
                  try {
                    if (type === 'icecandidate' && typeof fn === 'function') {
                      var wrapped = wrListeners.get(fn);
                      if (wrapped) return ogREL.call(this, type, wrapped, opt);
                    }
                  } catch (e) {}
                  return ogREL.apply(this, arguments);
                },
                2
              );
            }
          } catch (e) {}
        }

        /* c) getStats：RTCPeerConnection / RTCRtpSender / RTCRtpReceiver 都能吐候选对象 */
        wrPatchGetStats(PCP);
        wrPatchGetStats(window.RTCRtpSender && window.RTCRtpSender.prototype);
        wrPatchGetStats(window.RTCRtpReceiver && window.RTCRtpReceiver.prototype);

        /* d) 构造函数：默认剥掉 iceServers（断掉去 STUN 的路），不默认强制 relay */
        var OrigPC = window.RTCPeerConnection;
        if (typeof OrigPC === 'function') {
          var WrappedPC = function (cfg, cons) {
            var cleaned = cfg;
            try {
              if (cfg && typeof cfg === 'object') {
                var base = {};
                for (var k in cfg) {
                  if (Object.prototype.hasOwnProperty.call(cfg, k)) base[k] = cfg[k];
                }
                if (!WR_KEEP_ICE) base.iceServers = [];
                if (WR_FORCE_RELAY && !base.iceTransportPolicy) base.iceTransportPolicy = 'relay';
                cleaned = base;
              } else {
                var empty = {};
                if (!WR_KEEP_ICE) empty.iceServers = [];
                if (WR_FORCE_RELAY) empty.iceTransportPolicy = 'relay';
                cleaned = empty;
              }
            } catch (e) {
              cleaned = cfg;
            }
            if (arguments.length > 1) return new OrigPC(cleaned, cons);
            return new OrigPC(cleaned);
          };
          WrappedPC.prototype = OrigPC.prototype;
          /* 复制静态成员（generateCertificate 等），不用 setPrototypeOf：
             换掉包装函数的 [[Prototype]] 会让 toString 查不到被 mask 过的 Function.prototype，
             [native code] 约定当场破功。 */
          try {
            Object.getOwnPropertyNames(OrigPC).forEach(function (k) {
              if (k === 'prototype' || k === 'name' || k === 'length') return;
              try {
                Object.defineProperty(WrappedPC, k, Object.getOwnPropertyDescriptor(OrigPC, k));
              } catch (e) {}
            });
          } catch (e) {}
          mask(WrappedPC, 'RTCPeerConnection', 0);
          try {
            window.RTCPeerConnection = WrappedPC;
          } catch (e) {}
          try {
            if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = WrappedPC;
          } catch (e) {}
        }

        /* e) RTCIceCandidate 构造入参：页面自己 new 出来的候选对象同样不能带真地址 */
        if (WR_ORIG_IC && typeof WR_ORIG_IC === 'function') {
          var WrappedIC = function (init) {
            var cfg = init;
            try {
              if (cfg && typeof cfg === 'object') {
                var bc = {};
                for (var k2 in cfg) {
                  if (Object.prototype.hasOwnProperty.call(cfg, k2)) bc[k2] = cfg[k2];
                }
                if (typeof bc.candidate === 'string') bc.candidate = wrCandidate(bc.candidate);
                if (typeof bc.address === 'string') bc.address = wrFakeAddr(bc.address);
                if (typeof bc.relatedAddress === 'string') bc.relatedAddress = wrFakeAddr(bc.relatedAddress);
                if (typeof bc.url === 'string') bc.url = wrV4InText(bc.url);
                cfg = bc;
              }
            } catch (e) {
              cfg = init;
            }
            return new WR_ORIG_IC(cfg);
          };
          WrappedIC.prototype = WR_ORIG_IC.prototype;
          try {
            Object.getOwnPropertyNames(WR_ORIG_IC).forEach(function (k) {
              if (k === 'prototype' || k === 'name' || k === 'length') return;
              try {
                Object.defineProperty(WrappedIC, k, Object.getOwnPropertyDescriptor(WR_ORIG_IC, k));
              } catch (e) {}
            });
          } catch (e) {}
          mask(WrappedIC, 'RTCIceCandidate', 0);
          try {
            window.RTCIceCandidate = WrappedIC;
          } catch (e) {}
        }
      }
    } catch (e) {}
  }
}