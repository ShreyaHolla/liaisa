/**
 * GoDaddy Node.js Hosting email gateway. SMTP is not available from the hosting containers; the platform
 * instead offers a local HTTP endpoint that only the deployed app can reach. No SMTP login is needed.
 * Selected with MAIL_TRANSPORT=gateway. A 200 means "accepted", not "delivered".
 */
export const GATEWAY_URL = 'http://127.0.0.1:2525/api/email/send';

const asList = (v) => (Array.isArray(v) ? v : [v]).filter(Boolean).map(String);
const bareAddress = (from) => /<([^>]+)>/.exec(String(from ?? ''))?.[1] ?? from;

function gatewayError(code, message) {
  const err = new Error(message);
  err.code = code; // stored in `emails.error` and shown nowhere else, so keep it short and free of addresses
  return err;
}

// The gateway itself gives up after 30 s, so wait a little longer and let its answer arrive first: a shorter
// timeout here would record a failure for a send that then goes out, and the owner's retry would send it twice.
export function createGatewayMailer({ url = GATEWAY_URL, fetchImpl = globalThis.fetch, timeoutMs = 35_000 } = {}) {
  async function post(body) {
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw gatewayError(err?.name === 'TimeoutError' ? 'GATEWAY_TIMEOUT' : 'GATEWAY_UNREACHABLE', 'email gateway unreachable');
    }
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON body: judged by status only */ }
    return { status: res.status, ok: res.status === 200 && data?.success !== false, data };
  }

  return {
    async send(message) {
      const base = {
        to: asList(message.to),
        subject: message.subject,
        ...(message.text ? { text: message.text } : {}),
        ...(message.html ? { html: message.html } : {}),
        ...(message.replyTo ? { replyTo: message.replyTo } : {}),
      };
      // Try the sender the app chose. A 400 is most often a sender the gateway will not accept, so retry once with
      // the bare address, then once with no sender (the platform default). Anything else is final.
      const senders = message.from ? [message.from, bareAddress(message.from), undefined] : [undefined];
      let last = null;
      for (const from of [...new Set(senders)]) {
        last = await post(from ? { ...base, from } : base);
        if (last.ok) return { messageId: last.data?.messageId ?? null, accepted: base.to };
        if (last.status !== 400) break;
      }
      throw gatewayError(`GATEWAY_${last?.status ?? 'FAILED'}`, 'email gateway rejected the message');
    },
  };
}
