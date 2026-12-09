import test from 'node:test';
import assert from 'node:assert/strict';
import { createGatewayMailer, GATEWAY_URL } from '../../src/mail/gatewayTransport.js';

const reply = (status, body) => async () => ({ status, json: async () => body });

function recorder(...responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers });
    const next = responses.shift() ?? reply(200, { success: true, messageId: 'm-1' });
    return next();
  };
  return { calls, fetchImpl };
}

const msg = { from: '"Pearlsify via Liaisa" <hello@liaisa.co.in>', to: 'tia@example.test', subject: 'Hi', text: 'Body', replyTo: 'owner@example.test' };

test('gateway: posts JSON to the local gateway with to as an array and returns the messageId', async () => {
  const { calls, fetchImpl } = recorder();
  const info = await createGatewayMailer({ fetchImpl }).send(msg);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, GATEWAY_URL);
  assert.equal(calls[0].headers['content-type'], 'application/json');
  assert.deepEqual(calls[0].body.to, ['tia@example.test']);
  assert.equal(calls[0].body.subject, 'Hi');
  assert.equal(calls[0].body.text, 'Body');
  assert.equal(calls[0].body.replyTo, 'owner@example.test');
  assert.equal(calls[0].body.from, msg.from);
  assert.equal(info.messageId, 'm-1');
});

test('gateway: a 400 retries with the bare address, then with no sender', async () => {
  const { calls, fetchImpl } = recorder(reply(400, { error: 'x' }), reply(400, { error: 'x' }), reply(200, { success: true, messageId: 'm-2' }));
  const info = await createGatewayMailer({ fetchImpl }).send(msg);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].body.from, 'hello@liaisa.co.in');
  assert.equal('from' in calls[2].body, false);
  assert.equal(info.messageId, 'm-2');
});

test('gateway: a non-200 other than 400 fails at once with a short code', async () => {
  const { calls, fetchImpl } = recorder(reply(500, {}));
  await assert.rejects(createGatewayMailer({ fetchImpl }).send(msg), (err) => err.code === 'GATEWAY_500');
  assert.equal(calls.length, 1);
});

test('gateway: success:false in a 200 is a failure', async () => {
  const { fetchImpl } = recorder(reply(200, { success: false }));
  await assert.rejects(createGatewayMailer({ fetchImpl }).send({ ...msg, from: undefined }), (err) => err.code === 'GATEWAY_200');
});

test('gateway: an unreachable gateway is GATEWAY_UNREACHABLE and the error text carries no address', async () => {
  const fetchImpl = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(createGatewayMailer({ fetchImpl }).send(msg), (err) => {
    assert.equal(err.code, 'GATEWAY_UNREACHABLE');
    assert.doesNotMatch(err.message, /example\.test/);
    return true;
  });
});

test('gateway: a timeout is GATEWAY_TIMEOUT', async () => {
  const fetchImpl = async () => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; };
  await assert.rejects(createGatewayMailer({ fetchImpl }).send(msg), (err) => err.code === 'GATEWAY_TIMEOUT');
});
