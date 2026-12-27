import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { rmSync, truncateSync, writeFileSync } from "node:fs";
import { createAnthropicProvider, createOpenAiProvider, createProviderFromConfig, loadImageAsContentPart, normalizeBaseUrl, } from "./provider.js";
function tmpFilePath(ext) {
    return join(tmpdir(), `mta-ai-${randomUUID()}${ext}`);
}
test("createAnthropicProvider formats text + image requests, headers, response, and usage", async () => {
    let capturedUrl = "";
    let capturedInit;
    const fakeFetch = async (input, init) => {
        capturedUrl = String(input);
        capturedInit = init;
        return new Response(JSON.stringify({
            model: "claude-sonnet-5-6",
            content: [
                { type: "thinking", text: "ignored" },
                { type: "text", text: "appId: com.example\n" },
                { type: "text", text: "- tapOn: login" },
            ],
            usage: {
                input_tokens: 120,
                output_tokens: 45,
            },
        }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const provider = createAnthropicProvider({
        apiKey: "sk-ant-secret-123",
        baseUrl: "https://anthropic.proxy.example.com/",
        fetchImpl: fakeFetch,
        timeoutMs: 5000,
    });
    assert.equal(provider.name, "anthropic");
    assert.equal(provider.model, "claude-sonnet-5-6");
    const result = await provider.complete({
        system: "Generate Maestro YAML.",
        maxTokens: 1024,
        messages: [
            {
                role: "user",
                content: [
                    { type: "text", text: "Analyze this screen" },
                    { type: "image", mediaType: "image/png", base64Data: "iVBORw0KGgo=" },
                ],
            },
        ],
    });
    assert.equal(capturedUrl, "https://anthropic.proxy.example.com/v1/messages");
    assert.equal(capturedInit?.method, "POST");
    assert.ok(capturedInit?.signal instanceof AbortSignal);
    const headers = capturedInit?.headers;
    assert.equal(headers["x-api-key"], "sk-ant-secret-123");
    assert.equal(headers["anthropic-version"], "2023-06-01");
    assert.equal(headers["content-type"], "application/json");
    const payload = JSON.parse(String(capturedInit?.body));
    assert.deepEqual(payload, {
        model: "claude-sonnet-5-6",
        max_tokens: 1024,
        system: "Generate Maestro YAML.",
        messages: [
            {
                role: "user",
                content: [
                    { type: "text", text: "Analyze this screen" },
                    {
                        type: "image",
                        source: {
                            type: "base64",
                            media_type: "image/png",
                            data: "iVBORw0KGgo=",
                        },
                    },
                ],
            },
        ],
    });
    assert.equal(result.text, "appId: com.example\n- tapOn: login");
    assert.equal(result.model, "claude-sonnet-5-6");
    assert.deepEqual(result.usage, { inputTokens: 120, outputTokens: 45 });
});
test("createAnthropicProvider redacts API key on HTTP errors and rejects empty responses", async () => {
    const secret = "sk-ant-never-leak-me";
    const errorProvider = createAnthropicProvider({
        apiKey: secret,
        fetchImpl: async () => new Response(`Invalid key provided: ${secret}`, {
            status: 401,
            statusText: "Unauthorized",
        }),
    });
    await assert.rejects(() => errorProvider.complete({
        messages: [{ role: "user", content: "hello" }],
    }), (err) => {
        assert.match(err.message, /Anthropic API error \(401\)/);
        assert.ok(!err.message.includes(secret), "API key must never leak");
        assert.match(err.message, /\[REDACTED\]/);
        return true;
    });
    const emptyProvider = createAnthropicProvider({
        apiKey: secret,
        fetchImpl: async () => new Response(JSON.stringify({ content: [] }), { status: 200 }),
    });
    await assert.rejects(() => emptyProvider.complete({
        messages: [{ role: "user", content: "hello" }],
    }), /empty response/i);
});
test("createOpenAiProvider formats system, text + image_url, headers, response, and usage", async () => {
    let capturedUrl = "";
    let capturedInit;
    const fakeFetch = async (input, init) => {
        capturedUrl = String(input);
        capturedInit = init;
        return new Response(JSON.stringify({
            model: "gpt-6-luna-snapshot",
            choices: [
                {
                    message: {
                        role: "assistant",
                        content: "classification: selector_broken",
                    },
                },
            ],
            usage: {
                prompt_tokens: 210,
                completion_tokens: 32,
            },
        }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const provider = createOpenAiProvider({
        apiKey: "sk-openai-secret-456",
        fetchImpl: fakeFetch,
    });
    assert.equal(provider.name, "openai");
    assert.equal(provider.model, "gpt-6-luna");
    const result = await provider.complete({
        system: "Triage mobile E2E failure.",
        messages: [
            {
                role: "user",
                content: [
                    { type: "text", text: "What failed?" },
                    { type: "image", mediaType: "image/jpeg", base64Data: "/9j/4AAQ" },
                ],
            },
        ],
    });
    assert.equal(capturedUrl, "https://api.openai.com/v1/chat/completions");
    assert.equal(capturedInit?.method, "POST");
    assert.ok(capturedInit?.signal instanceof AbortSignal);
    const headers = capturedInit?.headers;
    assert.equal(headers.Authorization, "Bearer sk-openai-secret-456");
    assert.equal(headers["content-type"], "application/json");
    const payload = JSON.parse(String(capturedInit?.body));
    assert.deepEqual(payload, {
        model: "gpt-6-luna",
        messages: [
            { role: "system", content: "Triage mobile E2E failure." },
            {
                role: "user",
                content: [
                    { type: "text", text: "What failed?" },
                    {
                        type: "image_url",
                        image_url: { url: "data:image/jpeg;base64,/9j/4AAQ" },
                    },
                ],
            },
        ],
    });
    assert.equal(result.text, "classification: selector_broken");
    assert.equal(result.model, "gpt-6-luna-snapshot");
    assert.deepEqual(result.usage, { inputTokens: 210, outputTokens: 32 });
});
test("createOpenAiProvider redacts API key on HTTP errors and rejects empty responses", async () => {
    const secret = "sk-openai-never-leak";
    const errorProvider = createOpenAiProvider({
        apiKey: secret,
        fetchImpl: async () => new Response(`Bad auth token ${secret}`, { status: 403 }),
    });
    await assert.rejects(() => errorProvider.complete({
        messages: [{ role: "user", content: "ping" }],
    }), (err) => {
        assert.match(err.message, /OpenAI API error \(403\)/);
        assert.ok(!err.message.includes(secret), "API key must never leak");
        return true;
    });
    const emptyProvider = createOpenAiProvider({
        apiKey: secret,
        fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: null } }] }), {
            status: 200,
        }),
    });
    await assert.rejects(() => emptyProvider.complete({
        messages: [{ role: "user", content: "ping" }],
    }), /empty response/i);
});
test("providers reject truncated and refused answers instead of returning partial text", async () => {
    const respond = (body) => async () => new Response(JSON.stringify(body));
    const request = { messages: [{ role: "user", content: "hello" }] };
    const text = "appId: com.example\n---\n- launchApp";
    for (const reason of ["max_tokens", "model_context_window_exceeded", "refusal"]) {
        const provider = createAnthropicProvider({
            apiKey: "k",
            fetchImpl: respond({ stop_reason: reason, content: [{ type: "text", text }] }),
        });
        await assert.rejects(() => provider.complete(request), {
            message: `Anthropic returned an incomplete response (${reason})`,
        });
    }
    for (const reason of ["length", "content_filter"]) {
        const provider = createOpenAiProvider({
            apiKey: "k",
            fetchImpl: respond({ choices: [{ finish_reason: reason, message: { content: text } }] }),
        });
        await assert.rejects(() => provider.complete(request), {
            message: `OpenAI returned an incomplete response (${reason})`,
        });
    }
});
test("loadImageAsContentPart loads PNG and JPEG files as base64", () => {
    const pngPath = tmpFilePath(".png");
    const jpgPath = tmpFilePath(".JPG");
    try {
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
        const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
        writeFileSync(pngPath, pngBytes);
        writeFileSync(jpgPath, jpgBytes);
        assert.deepEqual(loadImageAsContentPart(pngPath), {
            type: "image",
            mediaType: "image/png",
            base64Data: pngBytes.toString("base64"),
        });
        assert.deepEqual(loadImageAsContentPart(jpgPath), {
            type: "image",
            mediaType: "image/jpeg",
            base64Data: jpgBytes.toString("base64"),
        });
    }
    finally {
        rmSync(pngPath, { force: true });
        rmSync(jpgPath, { force: true });
    }
});
test("loadImageAsContentPart rejects missing files, unsupported extensions, and >10 MiB files", () => {
    assert.throws(() => loadImageAsContentPart(tmpFilePath(".png")), /Failed to read image file/);
    const txtPath = tmpFilePath(".txt");
    const bigPngPath = tmpFilePath(".png");
    try {
        writeFileSync(txtPath, "not an image");
        assert.throws(() => loadImageAsContentPart(txtPath), /Unsupported image extension/);
        writeFileSync(bigPngPath, "");
        truncateSync(bigPngPath, 10 * 1024 * 1024 + 1);
        assert.throws(() => loadImageAsContentPart(bigPngPath), /exceeds 10 MiB limit/);
    }
    finally {
        rmSync(txtPath, { force: true });
        rmSync(bigPngPath, { force: true });
    }
});
test("createProviderFromConfig resolves defaults, custom apiKeyEnv, and errors on missing env var", async () => {
    const defaultAnthropic = createProviderFromConfig({
        env: { ANTHROPIC_API_KEY: "ant-default-key" },
        fetchImpl: async (_url, init) => {
            const headers = init?.headers;
            assert.equal(headers["x-api-key"], "ant-default-key");
            return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), { status: 200 });
        },
    });
    assert.equal(defaultAnthropic.name, "anthropic");
    assert.equal(defaultAnthropic.model, "claude-sonnet-5-6");
    assert.equal((await defaultAnthropic.complete({
        messages: [{ role: "user", content: "hi" }],
    })).text, "ok");
    const customOpenAi = createProviderFromConfig({
        provider: "openai",
        model: "gpt-4o-mini",
        apiKeyEnv: "MY_CUSTOM_OPENAI_KEY",
        baseUrl: "https://custom-openai.example.com",
        env: { MY_CUSTOM_OPENAI_KEY: "custom-key-val" },
        fetchImpl: async (url, init) => {
            assert.equal(String(url), "https://custom-openai.example.com/v1/chat/completions");
            const headers = init?.headers;
            assert.equal(headers.Authorization, "Bearer custom-key-val");
            return new Response(JSON.stringify({ choices: [{ message: { content: "hi" } }] }), { status: 200 });
        },
    });
    assert.equal(customOpenAi.name, "openai");
    assert.equal(customOpenAi.model, "gpt-4o-mini");
    assert.equal((await customOpenAi.complete({
        messages: [{ role: "user", content: "hi" }],
    })).text, "hi");
    assert.throws(() => createProviderFromConfig({
        provider: "openai",
        env: {},
    }), /OPENAI_API_KEY/);
    assert.throws(() => createProviderFromConfig({
        provider: "anthropic",
        apiKeyEnv: "TEAM_CLAUDE_KEY",
        env: { TEAM_CLAUDE_KEY: "   " },
    }), /TEAM_CLAUDE_KEY/);
});
test("postJson redacts API key on network rejections (Error and non-Error), statusText, and truncates long error bodies", async () => {
    const secret = "sk-network-secret-789";
    const errRejectProvider = createAnthropicProvider({
        apiKey: secret,
        fetchImpl: async () => {
            throw new Error(`ECONNREFUSED using key ${secret}`);
        },
    });
    await assert.rejects(() => errRejectProvider.complete({ messages: [{ role: "user", content: "hi" }] }), (err) => {
        assert.match(err.message, /Anthropic request failed:/);
        assert.ok(!err.message.includes(secret));
        assert.match(err.message, /\[REDACTED\]/);
        return true;
    });
    const nonErrorRejectProvider = createOpenAiProvider({
        apiKey: secret,
        fetchImpl: async () => Promise.reject(`string failure ${secret}`),
    });
    await assert.rejects(() => nonErrorRejectProvider.complete({ messages: [{ role: "user", content: "hi" }] }), (err) => {
        assert.match(err.message, /OpenAI request failed: string failure \[REDACTED\]/);
        assert.ok(!err.message.includes(secret));
        return true;
    });
    const statusTextProvider = createOpenAiProvider({
        apiKey: secret,
        fetchImpl: async () => new Response("", {
            status: 401,
            statusText: `Unauthorized key ${secret}`,
        }),
    });
    await assert.rejects(() => statusTextProvider.complete({ messages: [{ role: "user", content: "hi" }] }), (err) => {
        assert.match(err.message, /OpenAI API error \(401\): Unauthorized key \[REDACTED\]/);
        assert.ok(!err.message.includes(secret));
        return true;
    });
    const longBodyProvider = createAnthropicProvider({
        apiKey: secret,
        fetchImpl: async () => new Response("E".repeat(800), { status: 502 }),
    });
    await assert.rejects(() => longBodyProvider.complete({ messages: [{ role: "user", content: "hi" }] }), (err) => {
        const detail = err.message.replace(/^Anthropic API error \(502\): /, "");
        assert.equal(detail.length, 500);
        assert.ok(detail.endsWith("..."));
        return true;
    });
});
test("providers reject null and non-object JSON bodies on HTTP 200", async () => {
    for (const payload of [null, "hello", 42, ["array"]]) {
        const anthropic = createAnthropicProvider({
            apiKey: "sk-ant-test",
            fetchImpl: async () => new Response(JSON.stringify(payload), { status: 200 }),
        });
        await assert.rejects(() => anthropic.complete({ messages: [{ role: "user", content: "hi" }] }), /non-object JSON response/i);
        const openai = createOpenAiProvider({
            apiKey: "sk-openai-test",
            fetchImpl: async () => new Response(JSON.stringify(payload), { status: 200 }),
        });
        await assert.rejects(() => openai.complete({ messages: [{ role: "user", content: "hi" }] }), /non-object JSON response/i);
    }
});
test("normalizeBaseUrl validates URLs, strips trailing slashes, and rejects invalid/credentialed/empty baseUrl", () => {
    assert.equal(normalizeBaseUrl("https://proxy.example.com/v1///"), "https://proxy.example.com/v1");
    assert.equal(normalizeBaseUrl("  http://localhost:8080/  "), "http://localhost:8080");
    for (const bad of [
        "",
        "   ",
        "not-a-url",
        "ftp://example.com",
        "file:///etc/passwd",
        "https://user:pass@example.com",
        "https://user@example.com",
        "https://example.com?token=abc",
        "https://example.com#section",
    ]) {
        assert.throws(() => normalizeBaseUrl(bad), /Invalid baseUrl/);
        assert.throws(() => createAnthropicProvider({ apiKey: "sk-test", baseUrl: bad }), /Invalid baseUrl/);
        assert.throws(() => createOpenAiProvider({ apiKey: "sk-test", baseUrl: bad }), /Invalid baseUrl/);
    }
});
test("providers reject invalid timeoutMs values", () => {
    for (const badTimeout of [0, -1, -5000, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.throws(() => createAnthropicProvider({ apiKey: "sk-test", timeoutMs: badTimeout }), /Invalid timeoutMs/);
        assert.throws(() => createOpenAiProvider({ apiKey: "sk-test", timeoutMs: badTimeout }), /Invalid timeoutMs/);
    }
});
test("loadImageAsContentPart rejects 0-byte image files", () => {
    const emptyPngPath = tmpFilePath(".png");
    try {
        writeFileSync(emptyPngPath, Buffer.alloc(0));
        assert.throws(() => loadImageAsContentPart(emptyPngPath), /empty \(0 bytes\)/);
    }
    finally {
        rmSync(emptyPngPath, { force: true });
    }
});
