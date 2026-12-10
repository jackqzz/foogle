/**
 * Google QR SMS Auto - Main-world Navigator Spoofing v2.4
 * Based on: https://github.com/havenicec/google-qr-sms-helper (MIT, havenicec)
 * v2.4: Only spoof on verification paths, skip sign-in pages to avoid "browser unsafe"
 */
(() => {
  const path = location.pathname;
  const needsSpoof =
    path.includes("/challenge/") ||
    path.includes("/uplevelingstep/") ||
    path.includes("/devicephoneverification/") ||
    path.includes("/IdvUplevelingUi/") ||
    path.includes("/DevicePhoneVerificationUi/");

  if (!needsSpoof) return;

  const IPAD_MINI_UA = "Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1";
  Object.defineProperty(navigator, 'userAgent', { get: () => IPAD_MINI_UA, configurable: true });
  Object.defineProperty(navigator, 'appVersion', { get: () => "5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1", configurable: true });
  Object.defineProperty(navigator, 'platform', { get: () => 'iPad', configurable: true });
  Object.defineProperty(navigator, 'vendor', { get: () => 'Apple Computer, Inc.', configurable: true });
  Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5, configurable: true });
  Object.defineProperty(navigator, 'userAgentData', { get: () => undefined, configurable: true });
})();