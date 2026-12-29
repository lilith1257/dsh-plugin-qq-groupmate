import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { OneBotClient, OneBotServer } from '../lib/onebot.js';
import { ImageGenQueue } from '../lib/imagegen.js';

const logger = { info() {}, warn() {}, error() {} };

test('forward WS uses the configured token once and keeps other parameters', () => {
    const client = new OneBotClient({
        logger, wsUrl: 'wss://bot.example/ws?mode=11&access_token=obsolete', accessToken: 'new +&/',
    });
    const url = new URL(client.buildUrl());
    assert.deepEqual(url.searchParams.getAll('access_token'), ['new +&/']);
    assert.equal(url.searchParams.get('mode'), '11');
    assert.equal(client.safeUrl(), 'wss://bot.example');
});

test('a replacement OneBot connection cancels old requests and clears the old identity', async t => {
    const received = [];
    const server = new OneBotServer({ logger, onEvent: e => received.push(e), callTimeoutMs: 250 });
    t.after(() => server.close());
    const link = () => ({
        send(text) { this.request = JSON.parse(text); },
        close() { this.closed = true; this.onClose?.(); },
        login(user_id) {
            this.onMessage(JSON.stringify({ echo: this.request.echo, status: 'ok', data: { user_id } }));
        },
    });
    const first = link();
    server.accept(first);
    first.login(41);
    await Promise.resolve();
    assert.equal(server.self, 41);
    const pending = server.call('get_group_info').catch(error => error.message);
    const next = link();
    server.accept(next);
    assert.equal(first.closed, true);
    assert.equal(server.self, undefined);
    first.onMessage?.(JSON.stringify({ post_type: 'message' }));
    assert.deepEqual(received, []);
    assert.match(await pending, /断开/);
    next.login(42);
    await Promise.resolve();
    assert.equal(server.self, 42);
});

test('queued sends retain their originating session across reconnects', { timeout: 3000 }, async t => {
    const gate = Promise.withResolvers();
    const finished = Promise.withResolvers();
    const sent = [];
    const attempts = [];
    const link = {
        send(text) {
            const req = JSON.parse(text);
            if (req.action === 'send_private_msg') sent.push(req.params.message);
            this.onMessage(JSON.stringify({ echo: req.echo, status: 'ok', data: { user_id: 41 } }));
        },
        close() { this.onClose?.(); },
    };
    const server = new OneBotServer({ logger, onEvent: e => queue.enqueue({ userId: 12 }, [e.text]) });
    t.after(() => server.close());
    const client = server.forRuntime(new AbortController().signal);
    const queue = new ImageGenQueue({
        logger,
        client: {
            enabled: true, settings: { maxQueue: 3, maxPerReply: 1 }, refundQuota() {},
            async generate(prompt) { await gate.promise; return prompt; },
        },
        async send(target, result) {
            attempts.push(result);
            try { await client.sendPrivateMessage(target.userId, result); }
            finally { if (result === 'new') finished.resolve(); }
        },
    });
    const first = { ...link };
    server.accept(first);
    first.onMessage('{"text":"old"}');
    const second = { ...link };
    server.accept(second);
    second.onMessage('{"text":"new"}');
    gate.resolve();
    await finished.promise;
    assert.deepEqual(attempts, ['old', 'new']);
    assert.deepEqual(sent, ['new']);
});

test('reverse WS recovers when a temporarily occupied port is released', async t => {
    const host = '127.0.0.1';
    const busy = createServer();
    busy.listen(0, host);
    await once(busy, 'listening');
    const listenPort = busy.address().port;
    const errors = [];
    const server = new OneBotServer({
        logger: { ...logger, error: (...args) => errors.push(args) },
        listenHost: host, listenPort, reconnectMinMs: 20, reconnectMaxMs: 80,
    });
    t.after(() => { server.close(); if (busy.listening) busy.close(); });
    server.start();
    for (let i = 0; i < 50 && !errors.length; i++) await delay(10);
    assert.equal(errors.length, 1);
    await new Promise(resolve => busy.close(resolve));
    for (let i = 0; i < 100 && !server.server?.server?.listening; i++) await delay(10);
    assert.equal(server.server?.server?.listening, true);
    const ws = new WebSocket('ws://' + host + ':' + listenPort);
    t.after(() => ws.close());
    await once(ws, 'open');
    assert.equal(server.isConnected, true);
});

test('closing the plugin while the port is occupied cancels the scheduled retry', async t => {
    const host = '127.0.0.1';
    const busy = createServer();
    busy.listen(0, host);
    await once(busy, 'listening');
    const listenPort = busy.address().port;
    const states = [];
    const server = new OneBotServer({
        logger, listenHost: host, listenPort, reconnectMinMs: 50,
        onStateChange(connected, _id, detail) { states.push({ connected, detail }); },
    });
    t.after(() => { server.close(); if (busy.listening) busy.close(); });
    server.start();
    for (let i = 0; i < 50 && !states.length; i++) await delay(10);
    assert.match(states[0].detail, /EADDRINUSE/);
    server.close();
    await new Promise(resolve => busy.close(resolve));
    await delay(90);
    assert.equal(server.server, undefined);
    assert.equal(server.retryTimer, undefined);
    assert.equal(states.length, 1);
});
