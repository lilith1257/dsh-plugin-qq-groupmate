import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiLlmClient, createLlmRouter, normalizeApiProviders } from '../lib/api-client.js';

const options = {
    provider: 'chat', model: 'one', messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }],
    backup: { provider: 'backup', model: 'two' }, backupOnEmpty: true,
};
const stop = { type: 'finish', reason: { kind: 'stop' } };
const delta = text => ({ type: 'text-delta', index: 0, text });

test('rc.2 cancellation and an ABORTED result never invoke the backup or start cooldown', async () => {
    for (const kind of ['aborted', 'error']) {
        const calls = [];
        const cancelled = { type: 'finish', reason: { kind, failure: { code: 'ABORTED', message: 'cancelled' } } };
        const router = createLlmRouter({
            async *stream(req) {
                calls.push(req.provider);
                if (calls.length === 1) yield cancelled;
                else { yield delta('answer'); yield stop; }
            },
        }, new ApiLlmClient([]));
        assert.deepEqual(await Array.fromAsync(router.stream(options)), [cancelled]);
        assert.deepEqual(await Array.fromAsync(router.stream(options)), [delta('answer'), stop]);
        assert.deepEqual(calls, ['chat', 'chat']);
    }
});

test('a server failure can switch models before output, never after the first delta', async () => {
    const failure = { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', status: 503, message: 'busy' } } };
    for (const sent of [false, true]) {
        const calls = [];
        const router = createLlmRouter({
            async *stream(req) {
                calls.push(req.provider);
                if (req.provider === 'backup') { yield delta('backup'); yield stop; return; }
                if (sent) yield delta('first');
                yield failure;
            },
        }, new ApiLlmClient([]));
        assert.deepEqual(await Array.fromAsync(router.stream(options)), sent ? [delta('first'), failure] : [delta('backup'), stop]);
        assert.deepEqual(calls, sent ? ['chat'] : ['chat', 'backup']);
    }
});

function api(protocol = 'openai') {
    return new ApiLlmClient(normalizeApiProviders([{
        id: 'chat', protocol, baseUrl: 'https://sample.invalid', apiKey: 'fixture-key',
        headers: { Authorization: 'Bearer override-key' },
    }]));
}

test('both custom streams retain a last data line with no newline', async t => {
    for (const protocol of ['openai', 'anthropic']) {
        const data = protocol === 'anthropic'
            ? 'event: content_block_delta\r\ndata: {"delta":{"type":"text_delta","text":"你好"}}'
            : 'data: {"choices":[{"delta":{"content":"你好"}}]}';
        t.mock.method(globalThis, 'fetch', async () => new Response(data));
        assert.deepEqual(await Array.fromAsync(api(protocol).stream(options)), [delta('你好'), stop]);
        t.mock.restoreAll();
    }
});

test('a user header replaces the default regardless of case, model errors keep secrets private', async t => {
    let authorization;
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        authorization = new Headers(options.headers).get('authorization');
        return new Response('bad credential fixture-key or Bearer override-key', { status: 401 });
    });
    const client = api();
    await assert.rejects(client.listModels('chat'), error => {
        assert.match(error.message, /401/);
        assert.doesNotMatch(error.message, /fixture-key|override-key/);
        return true;
    });
    assert.equal(authorization, 'Bearer override-key');
    const [failure] = await Array.fromAsync(client.stream(options));
    assert.equal(failure.reason.failure.code, 'HTTP_401');
    assert.doesNotMatch(failure.reason.failure.message, /fixture-key|override-key/);
});
