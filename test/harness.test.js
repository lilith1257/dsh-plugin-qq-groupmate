import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parse } from 'yaml';
import { boot, evaluatePluginCompatibility, getDshRuntimeVersion, initProfile, readProfilePatches } from '@deepseek-ai/dsh-app-boot';
import { resolveConfig } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import * as Connection from '@deepseek-ai/dsh-client-connection';
import Commands from '@deepseek-ai/dsh-commands';
import Editor from '@deepseek-ai/dsh-config-editor';
import Llm, { LlmAdapter } from '@deepseek-ai/dsh-llm';
import Settings from '@deepseek-ai/dsh-settings';
import * as plugin from '../lib/index.js';
import { OneBotWebSocketServer } from '../lib/ws-server.js';

const host = '127.0.0.1';
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const [row] = parse(readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8'))[0].insert;

test('the shipped bundle passes the rc.2 install check and validates connection settings', () => {
    assert.equal(getDshRuntimeVersion(), '0.4.0-rc.2');
    assert.equal(evaluatePluginCompatibility(manifest), undefined);
    assert.equal(resolveConfig(plugin, row.config).get().mode, 'reverse');
    assert.throws(() => resolveConfig(plugin, { mode: 'forward', wsUrl: 'ws://' }), /wsUrl/);
    assert.throws(() => resolveConfig(plugin, { commandPrefix: ' ' }), /commandPrefix/);
    assert.throws(() => resolveConfig(plugin, { listenPort: 70000 }));
});

async function listen(server) {
    server.listen(0, host);
    await once(server, 'listening');
    return server.address().port;
}

// 真实的 DSH profile、配置文件和连接协议。只在回环地址通信，使用临时数据和本地模型。
async function fixture(t, beforeReply) {
    assert.equal(row.name, manifest.name);
    assert.equal(row.id, plugin.NS);
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'qq-groupmate-')));
    const dir = join(home, 'profiles', 'test');
    const previous = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    let ctx;
    const routes = new Map();
    const http = createServer((req, res) => {
        const route = routes.get(plugin.STATUS_CHANNEL);
        const kind = req.headers['x-test-peer'] === 'owner' ? 'owner' : 'guest';
        route.handler(req, res, { principal: { kind } });
    });
    t.after(async () => {
        http.close();
        await ctx?.fiber.dispose();
        if (previous === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = previous;
        rmSync(home, { recursive: true, force: true });
    });
    const port = await listen(http);
    const probe = createServer();
    const listenPort = await listen(probe);
    await new Promise(resolve => probe.close(resolve));
    const config = {
        ...row.config, listenPort, listenHost: host, logFile: '', provider: 'local', model: 'chat',
        trigger: { ...row.config.trigger, cooldownSeconds: 0 },
        protocolSide: { mode: 'external', autoStart: false },
        accessToken: 'test-only-token',
        apiProviders: [{ id: 'sample', baseUrl: 'https://example.invalid', apiKey: 'test-only-key',
            headers: { Authorization: 'test-only-header' } }],
        imageGen: { enabled: false, token: 'test-only-image' },
        web: { enabled: false, customApiKey: 'test-only-web' },
        ...Object.fromEntries(['voice', 'weather', 'bridge', 'notes', 'memory', 'learner', 'people',
            'reminders', 'wife', 'tarot'].map(key => [key, { enabled: false }])),
    };
    initProfile(dir, ['test-bundle']);
    const bundle = join(dir, 'node_modules', 'test-bundle');
    mkdirSync(bundle, { recursive: true });
    const profile = {
        name: 'test', startedBundles: ['test-bundle'], dir, patchPath: join(dir, 'cordis.patch.yml'),
        installAnchor: join(home, 'package.json'), cwd: home, home, overlayPaths: [],
    };
    writeFileSync(profile.installAnchor, '{"name":"qq-test"}');
    writeFileSync(join(dir, 'cordis.yml'), '[]\n');
    writeFileSync(join(bundle, 'package.json'), JSON.stringify({
        name: 'test-bundle', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } },
    }));
    const services = { editor: Editor, settings: Settings, llm: Llm, commands: Commands, connection: Connection };
    writeFileSync(join(bundle, 'cordis.patch.yml'), JSON.stringify([{ insert: [
        ...Object.keys(services).map(id => ({ id, name: 'cordis:' + id })),
        { id: row.id, name: 'cordis:qq', config },
    ] }]));
    const requests = [];
    class LocalAdapter extends LlmAdapter {
        async listModels(provider) { return ['chat', 'second'].map(id => ({ provider, id, name: id })); }
        async *stream(options) {
            requests.push(options);
            await beforeReply?.(options);
            yield { type: 'text-delta', index: 0, text: '收到测试消息' };
            yield { type: 'finish', reason: { kind: 'stop' } };
        }
    }
    async function start() {
        ctx = await boot('test', join(dir, 'cordis.yml'), readProfilePatches('test', profile), root => {
            root.provide('profileContext', profile);
            root.provide('appReady', { onReady(fn) { fn(); return () => {}; } });
            root.provide('webServer', {
                register(route) {
                    routes.set(route.path, route);
                    return () => routes.delete(route.path);
                },
            });
            Object.assign(root.loader.builtins, services, { qq: plugin });
        });
        ctx.llm.registerAdapter(['local'], new LocalAdapter());
        await ctx.fiber.await();
    }
    await start();
    async function call(method = 'status', kind = 'owner') {
        const response = await fetch('http://' + host + ':' + port + plugin.STATUS_CHANNEL + '/' + method, {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-test-peer': kind },
            body: JSON.stringify({ type: 'client-request', rpcId: '1', method, payload: null }),
            signal: AbortSignal.timeout(3000),
        });
        return Connection.serverResponseSchema.parse(await response.json()).result;
    }
    return {
        get ctx() { return ctx; }, listenPort, requests, call, profile,
        form: (redactSecrets = false) => ctx.settings.describe({ redactSecrets }).find(d => d.ns === row.id),
        async restart() { await ctx.fiber.dispose(); await start(); },
    };
}

test('DSH profile persists live edits, preserves secrets and refuses invalid or stale writes', async t => {
    const f = await fixture(t);
    const form = f.form(true);
    assert.equal(form.autoGenerate, false);
    assert.equal(form.applies, 'live');
    assert.doesNotMatch(JSON.stringify(form), /test-only-/);
    const wire = JSON.parse(JSON.stringify(form));
    const clientSchema = new Schema(wire.schema);
    assert.doesNotThrow(() => clientSchema(wire.value));
    assert.equal(f.form().value.provider, 'local');
    const entry = f.ctx.configEditor.entries().find(e => e.options.id === row.id);
    const reference = entry.fiber.effectiveConfig;
    await f.ctx.settings.mutate(row.id, [
        { op: 'set', path: ['apiProviders', '0', 'id'], value: 'edited' },
        { op: 'set', path: ['model'], value: 'second' },
    ], form.revision);
    assert.ok(entry.fiber.effectiveConfig === reference);
    assert.equal(reference.get().model, 'second');
    assert.equal(f.form().value.apiProviders[0].apiKey, 'test-only-key');
    assert.equal(f.form().value.apiProviders[0].headers.Authorization, 'test-only-header');
    assert.doesNotMatch(JSON.stringify(f.form(true)), /test-only-/);
    await f.ctx.settings.mutate(row.id, [{ op: 'set', path: ['apiProviders', '1'], value: { id: 'temporary' } }]);
    assert.equal(f.form().value.apiProviders.length, 2);
    await f.ctx.settings.mutate(row.id, [{ op: 'unset', path: ['apiProviders', '1'] }]);
    assert.equal(f.form().value.apiProviders[0].apiKey, 'test-only-key');
    const saved = readFileSync(f.profile.patchPath, 'utf8');
    assert.doesNotMatch(saved, /qq-groupmate-status|modelCatalog|privateChats/);
    await assert.rejects(f.ctx.settings.update(row.id, { mode: 'forward' }), /wsUrl/);
    await assert.rejects(f.ctx.settings.update(row.id, { model: 'stale' }, form.revision), /revision/);
    assert.equal(readFileSync(f.profile.patchPath, 'utf8'), saved);
    await f.restart();
    assert.equal(f.form().value.model, 'second');
    assert.equal(f.form().value.apiProviders[0].id, 'edited');
    assert.doesNotMatch(JSON.stringify(f.form(true)), /test-only-/);
});

test('owner-only status RPC and seven commands work with the DSH model catalog', async t => {
    const f = await fixture(t);
    assert.equal((await f.call('status', 'guest')).ok, false);
    assert.equal((await f.call('unknown')).ok, false);
    const status = await f.call();
    assert.equal(status.ok, true);
    assert.deepEqual(status.value.characters, ['default']);
    assert.ok(status.value.providers.includes('local'));
    assert.doesNotMatch(JSON.stringify(status), /test-only-/);
    const commands = f.ctx.commands;
    const agent = {};
    assert.deepEqual(commands.list(agent).map(c => c.name),
        ['qq', 'qq-card', 'qq-groups', 'qq-memory', 'qq-model', 'qq-reset', 'qq-say']);
    const change = await commands.find(agent, 'qq-model').handler({ rawInput: ' local/second' });
    assert.equal(change.kind, 'success');
    assert.equal(f.form().value.model, 'second');
    assert.match(commands.find(agent, 'qq').handler().text, /second/);
    await f.ctx.settings.update(row.id, { modelFetchProvider: 'local', modelFetchToken: 1 });
    assert.deepEqual((await f.call()).value.modelCatalog.models, ['chat', 'second']);
});

async function until(read) {
    const end = Date.now() + 4000;
    while (Date.now() < end) {
        const result = await read();
        if (result) return result;
        await delay(25);
    }
    assert.fail('Timed out waiting for a local OneBot event');
}

function localBot(send) {
    const sent = [];
    const receive = text => {
        const { action, params, echo } = JSON.parse(text);
        if (action.startsWith('send_')) sent.push({ action, params });
        const data = action === 'get_login_info' ? { user_id: 42, nickname: 'Test' }
            : action === 'get_group_member_list' ? [] : { message_id: 100 + sent.length };
        send(JSON.stringify({ echo, status: 'ok', retcode: 0, data }));
    };
    const message = (type, text, patch) => send(JSON.stringify({
        post_type: 'message', message_type: type, self_id: 42, user_id: 23,
        group_id: 71, time: Math.floor(Date.now() / 1000), sender: { nickname: 'Tester' },
        message: [...(type === 'group' ? [{ type: 'at', data: { qq: '42' } }] : []),
            { type: 'text', data: { text } }],
        ...patch,
    }));
    return { sent, receive, message };
}

test('reverse WS handles an @mention and private chat, model discovery keeps the socket open', async t => {
    const f = await fixture(t);
    const socket = new WebSocket('ws://' + host + ':' + f.listenPort + '/?access_token=test-only-token');
    t.after(() => socket.close());
    const bot = localBot(text => socket.send(text));
    socket.addEventListener('message', event => bot.receive(event.data));
    await once(socket, 'open');
    await until(async () => (await f.call()).value.self === '42');
    await f.ctx.settings.update(row.id, { modelFetchProvider: 'local', modelFetchToken: 1 });
    assert.equal((await f.call()).value.state, 'connected');
    bot.message('group', '初次见面');
    await until(async () => (await f.call()).value.groups[0]?.messages === 2);
    assert.equal(bot.sent[0].action, 'send_group_msg');
    assert.equal(f.requests.length, 0); // 角色卡招呼语
    bot.message('group', '这是群消息');
    const group = await until(() => bot.sent[1]);
    assert.equal(group.action, 'send_group_msg');
    assert.equal(group.params.group_id, 71);
    assert.match(JSON.stringify(group.params.message), /收到测试消息/);
    bot.message('private', '这是私聊', { sender: undefined });
    const direct = await until(() => bot.sent.find(x => x.action === 'send_private_msg'));
    assert.equal(direct.params.user_id, 23);
    assert.match(JSON.stringify(direct.params.message), /收到测试消息/);
    assert.equal(f.requests.length, 2);
    assert.equal(f.requests[0].provider, 'local');
    assert.equal(f.requests[0].model, 'chat');
    assert.match(JSON.stringify(f.requests[0].messages), /这是群消息/);
    assert.doesNotMatch(JSON.stringify(f.requests[1].messages), /这是群消息/);
    const status = (await f.call()).value;
    assert.equal(status.groups[0].id, '71');
    assert.equal(status.privateChats[0].id, '23');
});

test('switching to forward WS reconnects with the saved token and new model', async t => {
    const f = await fixture(t);
    let bot;
    const server = new OneBotWebSocketServer(connection => {
        bot = localBot(text => connection.send(text));
        connection.onMessage = bot.receive;
    }, 'test-only-token');
    await server.listen(0, host);
    t.after(() => server.close());
    const origin = 'ws://' + host + ':' + server.server.address().port;
    const wsUrl = origin + '/bot?access_token=test-only-previous';
    await f.ctx.settings.update(row.id, { mode: 'forward', wsUrl, model: 'second' });
    assert.doesNotMatch(JSON.stringify(f.form(true)), /test-only-/);
    assert.equal(f.form(false).value.wsUrl, wsUrl);
    const status = (await f.call()).value;
    assert.equal(status.wsOrigin, origin);
    assert.doesNotMatch(JSON.stringify(status), /test-only-/);
    await until(async () => (await f.call()).value.state === 'connected');
    bot.message('private', '请回答');
    await until(() => bot.sent.length);
    assert.equal(f.requests[0].model, 'second');
    assert.match(JSON.stringify(bot.sent[0].params.message), /收到测试消息/);
});

test('reverse WS and an in-flight reply survive chat edits, the next request uses the new model', async t => {
    const gate = Promise.withResolvers();
    const f = await fixture(t, () => gate.promise);
    t.after(() => gate.resolve());
    const socket = new WebSocket('ws://' + host + ':' + f.listenPort + '/?access_token=test-only-token');
    t.after(() => socket.close());
    const bot = localBot(text => socket.send(text));
    socket.addEventListener('message', event => bot.receive(event.data));
    await once(socket, 'open');
    await until(async () => (await f.call()).value.self === '42');
    bot.message('private', '第一条');
    await until(() => f.requests.length);
    await f.ctx.settings.update(row.id, {
        model: 'second', temperature: 0.35, maxTokens: 259,
        trigger: { ...f.form().value.trigger, cooldownSeconds: 0, privateChat: true },
    });
    assert.equal((await f.call()).value.self, '42');
    assert.equal(f.requests[0].signal.aborted, false);
    gate.resolve();
    await until(() => bot.sent.length === 1);
    await until(async () => (await f.call()).value.privateChats[0]?.messages === 2);
    bot.message('private', '第二条');
    await until(() => bot.sent.length === 2);
    assert.equal(f.requests[0].model, 'chat');
    assert.equal(f.requests[1].model, 'second');
    assert.equal(f.requests[1].temperature, 0.35);
    assert.equal(f.requests[1].maxTokens, 259);
    assert.match(JSON.stringify(f.requests[1].messages), /第一条/);
    await f.ctx.settings.update(row.id, { trigger: { ...f.form().value.trigger, privateChat: false } });
    bot.message('private', '暂停响应');
    await delay(75);
    assert.equal(f.requests.length, 2);
    await f.ctx.settings.update(row.id, { commandPrefix: '!', wsUrl: 'ws://unused.invalid' });
    assert.equal((await f.call()).value.self, '42');
    assert.equal(socket.readyState, WebSocket.OPEN);
    const closed = once(socket, 'close', { signal: AbortSignal.timeout(2500) });
    await f.ctx.settings.update(row.id, { reloadToken: 1 });
    await closed;
    assert.equal((await f.call()).value.self, '');
});

test('forward WS keeps one login for ordinary edits and reconnects on a token change', async t => {
    const f = await fixture(t);
    const logins = [];
    let bot;
    const server = new OneBotWebSocketServer((connection, req) => {
        logins.push(new URL(req.url, 'http://localhost').searchParams.get('access_token'));
        bot = localBot(text => connection.send(text));
        connection.onMessage = bot.receive;
    });
    await server.listen(0, host);
    t.after(() => { void server.close(); });
    const wsUrl = 'ws://' + host + ':' + server.server.address().port;
    await f.ctx.settings.update(row.id, { mode: 'forward', wsUrl });
    await until(async () => (await f.call()).value.self === '42');
    await f.ctx.settings.update(row.id, { models: [{ name: 'fast', provider: 'local', model: 'second' }],
        modelSlots: { chat: { model: 'fast' } }, listenPort: 3777 });
    await f.ctx.settings.update(row.id, { commandPrefix: '!', context: { maxTurns: 20, maxChars: 8000 } });
    assert.equal((await f.call()).value.self, '42');
    bot.message('private', '使用新模型');
    await until(() => bot.sent.length);
    assert.equal(f.requests[0].model, 'second');
    assert.deepEqual(logins, ['test-only-token']);
    await f.ctx.settings.update(row.id, { accessToken: 'test-only-next' });
    await until(async () => logins.length >= 2 && (await f.call()).value.self === '42');
    assert.deepEqual(logins, ['test-only-token', 'test-only-next']);
});

test('replacing a component retires its pending reply without closing the shared connection', async t => {
    const gate = Promise.withResolvers();
    const f = await fixture(t, () => gate.promise);
    t.after(() => gate.resolve());
    const socket = new WebSocket('ws://' + host + ':' + f.listenPort + '/?access_token=test-only-token');
    t.after(() => socket.close());
    const bot = localBot(text => socket.send(text));
    socket.addEventListener('message', event => bot.receive(event.data));
    await once(socket, 'open');
    await until(async () => (await f.call()).value.self === '42');
    bot.message('private', '来自旧组件');
    await until(() => f.requests.length === 1);
    await f.ctx.settings.update(row.id, { commandPrefix: '!' });
    assert.equal(f.requests[0].signal.aborted, true);
    assert.equal((await f.call()).value.self, '42');
    gate.resolve();
    await delay(60);
    assert.equal(bot.sent.length, 0);
    bot.message('private', '来自新组件');
    await until(() => bot.sent.length);
    assert.equal(bot.sent.length, 1);
    assert.equal(f.requests.length, 2);
    assert.equal(socket.readyState, WebSocket.OPEN);
});

test('a new OneBot session never receives an in-flight reply from the previous socket', async t => {
    const gate = Promise.withResolvers();
    const f = await fixture(t, () => gate.promise);
    t.after(() => gate.resolve());
    const connect = async () => {
        const socket = new WebSocket('ws://' + host + ':' + f.listenPort + '/?access_token=test-only-token');
        t.after(() => socket.close());
        const bot = localBot(text => socket.send(text));
        const login = Promise.withResolvers();
        socket.addEventListener('message', event => {
            bot.receive(event.data);
            if (JSON.parse(event.data).action === 'get_login_info') login.resolve();
        });
        await once(socket, 'open');
        await login.promise;
        return bot;
    };
    const first = await connect();
    first.message('private', '来自旧连接');
    await until(() => f.requests.length === 1);
    const next = await connect();
    gate.resolve();
    await delay(80);
    assert.equal(next.sent.length, 0);
    assert.equal(f.requests[0].signal.aborted, true);
    next.message('private', '来自新连接');
    await until(() => next.sent.length === 1);
    assert.equal(f.requests.length, 2);
});
