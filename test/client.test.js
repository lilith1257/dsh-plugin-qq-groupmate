import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { JSDOM, VirtualConsole } from 'jsdom';
import React, { act } from 'react';
import manifest from '../package.json' with { type: 'json' };

// 只替换页面外壳。实际执行 DSH 发布的 UI 组件、React 渲染和插件客户端工厂。
async function mount(t) {
    const errors = [];
    const virtualConsole = new VirtualConsole();
    virtualConsole.on('jsdomError', error => errors.push(error.message));
    const dom = new JSDOM('<!doctype html><main></main>', { url: 'http://localhost', virtualConsole });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Element = dom.window.Element;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(document.querySelector('main'));
    t.after(async () => {
        await act(async () => root.unmount());
        dom.window.close();
        delete globalThis.window;
        delete globalThis.document;
        delete globalThis.Element;
        delete globalThis.HTMLElement;
        delete globalThis.IS_REACT_ACT_ENVIRONMENT;
        assert.deepEqual(errors, []);
    });
    const require = createRequire(import.meta.url);
    const factories = new Map();
    const modules = new Map();
    window.__ModuleLoader__ = {
        load({ id, chunk, factory }) { factories.set(chunk ? './' + chunk : id, factory); },
    };
    await import('@deepseek-ai/dsh-client-ui-primitives/client');
    await import('../client.js');
    function load(id) {
        if (!factories.has(id)) return require(id);
        if (!modules.has(id)) modules.set(id, factories.get(id)(load));
        return modules.get(id);
    }
    const client = load(manifest.name);
    const writes = [];
    const calls = [];
    const snapshot = {
        status: 'ready', writable: true, revision: 12, user: {},
        value: { mode: 'reverse', apiProviders: [{ id: 'local', protocol: 'openai', baseUrl: 'https://example.invalid' }] },
    };
    const form = {
        getSnapshot: () => snapshot, subscribe: () => () => {},
        async mutate(ops, revision) { writes.push({ ops, revision }); return writes.length !== 2; },
    };
    const connection = {
        rpc: { async call(channel, method, payload, signal) {
            calls.push({ channel, method, signal });
            return { ok: true, value: { state: 'connected', detail: '测试连接正常', providers: ['local'] } };
        } },
    };
    let registration;
    client.apply({
        slots: {
            inject(slot, register) { assert.equal(slot, 'plugins.bundle.config'); return register(); },
            register(options, component) { registration = { options, component }; return () => {}; },
        },
        configForms: { get(ns) { assert.equal(ns, 'qq-groupmate'); return form; } },
        get(name) { assert.equal(name, 'connection'); return connection; },
    });
    assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-plugin-manager'));
    assert.equal(registration.options.name, 'plugins.bundle.config');
    assert.equal(registration.options.key, manifest.name);
    await act(async () => root.render(React.createElement(registration.component, registration.options.inject())));
    return { calls, writes };
}

test('the rc.2 plugin page renders, edits single fields and reports rejected saves', async t => {
    const { calls, writes } = await mount(t);
    assert.equal(calls[0].channel, '/qq-groupmate');
    assert.equal(calls[0].method, 'status');
    assert.match(document.body.textContent, /测试连接正常/);
    await act(async () => document.querySelector('.qgm-header').click());
    assert.ok(document.querySelectorAll('.qgm-fold').length > 1);
    const key = document.querySelector('input[aria-label="API Key"]');
    assert.equal(key.type, 'password');
    const endpoint = document.querySelector('input[aria-label="正向地址"]');
    assert.equal(endpoint.type, 'password');
    assert.equal(endpoint.value, '');
    await act(async () => {
        key.focus();
        key.value = 'test-only-input';
        key.blur();
    });
    assert.equal(key.value, '');
    assert.deepEqual(writes[0], { revision: 12, ops: [
        { op: 'set', path: ['apiProviders', '0', 'apiKey'], value: 'test-only-input' },
    ] });
    const button = label => [...document.querySelectorAll('button')].find(el => el.textContent === label);
    await act(async () => button('添加服务商').click());
    assert.deepEqual(writes[1].ops[0].path, ['apiProviders', '1']);
    assert.match(document.body.textContent, /保存失败/);
    await act(async () => button('删除').click());
    assert.deepEqual(writes[2].ops[0], { op: 'unset', path: ['apiProviders', '0'] });
    const edit = (placeholder, value) => {
        const input = document.querySelector('input[placeholder="' + placeholder + '"]');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, value);
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
        return input;
    };
    let model;
    await act(async () => {
        edit('名称', '测试项');
        model = edit('模型名', 'chat');
    });
    await act(async () => model.closest('.qgm-item').querySelector('button').click());
    assert.deepEqual(writes[3].ops, [{ op: 'set', path: ['models'], value: [
        { name: '测试项', provider: '', model: 'chat' },
    ] }]);
    await act(async () => document.querySelector('.qgm-header').click());
    assert.equal(document.querySelector('.qgm-body'), null);
});
