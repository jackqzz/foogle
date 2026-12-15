// A delivery owns only the wait for a displayed image. Ending it does not
// cancel an in-progress verification or close a shared browser.
const WINDOW = 60_000;
export class QrDelivery {
  constructor(startedAt = Date.now(), onRetry = () => {}) {
    this.startedAt = startedAt;
    this.controller = new AbortController();
    const age = Math.max(0, Date.now() - startedAt);
    this.retry = new Promise(resolve => {
      this.retryTimer = setTimeout(() => {
        this.retrying = true;
        resolve();
        onRetry();
      }, Math.max(0, WINDOW - age));
    });
    this.stopTimer = setTimeout(() => this.cancel('QR_TIMEOUT'), Math.max(0, 2 * WINDOW - age));
  }

  check() {
    if (!this.finished && Date.now() >= this.startedAt + 2 * WINDOW) this.cancel('QR_TIMEOUT');
    this.controller.signal.throwIfAborted();
  }

  async guard(operation) {
    this.check();
    const {signal} = this.controller;
    let abort;
    const stopped = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, {once:true});
    });
    try {
      const out = await Promise.race([operation, stopped]);
      this.check();
      return out;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  // Only read the existing page. Neither timer starts another challenge.
  async receive(read) {
    this.check();
    if (!this.retrying) {
      const image = await this.guard(Promise.race([read(), this.retry]));
      if (image) return image;
      await this.guard(this.retry);
    }
    this.check();
    const image = await this.guard(read());
    if (!image) throw Object.assign(new Error('未取得二维码图片'), {code:'QR_NO_IMAGE'});
    return image;
  }

  finish() {
    this.finished = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.stopTimer);
  }

  cancel(code = 'QR_CANCELLED') {
    this.finish();
    this.controller.abort(Object.assign(new Error(code), {code}));
  }
}
