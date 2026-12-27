import { test } from "node:test";
import assert from "node:assert/strict";
import {
  extractJsonPath,
  interpolateString,
  interpolateValue,
  redactSecrets,
  runPreflight,
} from "./preflight.js";
import type { OpenDeepLinkOptions } from "./device.js";

test("interpolateString replaces env vars and throws on missing var", () => {
  const result = interpolateString("https://${HOST}/auth?client=${CLIENT}", {
    HOST: "api.example.com",
    CLIENT: "ios",
  });
  assert.equal(result, "https://api.example.com/auth?client=ios");

  assert.throws(
    () => interpolateString("Bearer ${MISSING_SECRET}", {}),
    /Missing required environment variable "MISSING_SECRET"/,
  );
});

test("interpolateValue handles nested objects, arrays, and primitives", () => {
  const result = interpolateValue(
    {
      email: "${USER_EMAIL}",
      tags: ["e2e", "${ENV}"],
      remember: true,
      attempts: 1,
    },
    { USER_EMAIL: "qa@example.com", ENV: "staging" },
  );
  assert.deepEqual(result, {
    email: "qa@example.com",
    tags: ["e2e", "staging"],
    remember: true,
    attempts: 1,
  });
});

test("extractJsonPath extracts nested object and array paths", () => {
  assert.equal(
    extractJsonPath({ data: { session: { token: "jwt-123" } } }, "data.session.token"),
    "jwt-123",
  );
  assert.equal(
    extractJsonPath({ sessions: [{ access: "abc" }] }, "sessions.0.access"),
    "abc",
  );

  assert.throws(
    () => extractJsonPath({ data: {} }, "data.token"),
    /property "token" not found/,
  );
  assert.throws(
    () => extractJsonPath({ data: { token: "" } }, "data.token"),
    /non-empty string/,
  );
  assert.throws(
    () => extractJsonPath({}, "toString"),
    /property "toString" not found/,
  );
});

test("runPreflight api mode posts interpolated credentials and returns token env", async () => {
  let capturedUrl = "";
  let capturedInit: RequestInit | undefined;

  const fakeFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedInit = init;
    return new Response(
      JSON.stringify({ data: { accessToken: "real-backend-jwt" } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const result = await runPreflight(
    {
      login: {
        mode: "api",
        endpoint: "https://${API_HOST}/v1/login",
        headers: { "X-Api-Key": "${API_KEY}" },
        body: { email: "${QA_EMAIL}", password: "${QA_PASS}" },
        tokenPath: "data.accessToken",
        envVar: "AUTH_TOKEN",
      },
    },
    {
      fetchImpl: fakeFetch,
      env: {
        API_HOST: "staging.example.com",
        API_KEY: "k_123",
        QA_EMAIL: "qa@example.com",
        QA_PASS: "s3cr3t",
      },
    },
  );

  assert.equal(capturedUrl, "https://staging.example.com/v1/login");
  assert.equal(capturedInit?.method, "POST");
  assert.deepEqual(capturedInit?.headers, {
    "X-Api-Key": "k_123",
    "Content-Type": "application/json",
  });
  assert.deepEqual(JSON.parse(String(capturedInit?.body)), {
    email: "qa@example.com",
    password: "s3cr3t",
  });

  assert.equal(result.mode, "api");
  assert.equal(result.token, "real-backend-jwt");
  assert.deepEqual(result.env, { AUTH_TOKEN: "real-backend-jwt" });
});

test("runPreflight api mode injects session via deeplink with URL-encoded token", async () => {
  const fakeFetch: typeof fetch = async () =>
    new Response(JSON.stringify({ token: "a+b/c=d" }), { status: 200 });

  const opened: OpenDeepLinkOptions[] = [];
  const result = await runPreflight(
    {
      login: {
        mode: "api",
        endpoint: "https://auth.example.com/login",
        tokenPath: "token",
        inject: {
          method: "deeplink",
          platform: "ios",
          urlTemplate: "${APP_SCHEME}://login?token=${token}",
        },
      },
    },
    {
      fetchImpl: fakeFetch,
      env: { APP_SCHEME: "myapp" },
      device: "SIM-123",
      openLink: async (opts) => {
        opened.push(opts);
      },
    },
  );

  assert.equal(result.env.PREFLIGHT_TOKEN, "a+b/c=d");
  assert.deepEqual(opened, [
    {
      platform: "ios",
      url: "myapp://login?token=a%2Bb%2Fc%3Dd",
      device: "SIM-123",
    },
  ]);
});

test("runPreflight api mode uses runtime platform override and redacts token on deeplink failure", async () => {
  const fakeFetch: typeof fetch = async () =>
    new Response(JSON.stringify({ token: "super-secret-jwt" }), { status: 200 });

  await assert.rejects(
    () =>
      runPreflight(
        {
          login: {
            mode: "api",
            endpoint: "https://auth.example.com/login",
            tokenPath: "token",
            inject: {
              method: "deeplink",
              urlTemplate: "myapp://login?token=${token}",
            },
          },
        },
        {
          fetchImpl: fakeFetch,
          platform: "android",
          openLink: async (opts) => {
            assert.equal(opts.platform, "android");
            throw new Error(`adb failed opening ${opts.url}`);
          },
        },
      ),
    (err: Error) => {
      assert.doesNotMatch(err.message, /super-secret-jwt/);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    },
  );
});

test("runPreflight api mode throws on HTTP error status without leaking query params", async () => {
  const fakeFetch: typeof fetch = async () =>
    new Response("invalid credentials", { status: 401, statusText: "Unauthorized" });

  await assert.rejects(
    () =>
      runPreflight(
        {
          login: {
            mode: "api",
            endpoint: "https://auth.example.com/login?api_key=secret_key_99",
            tokenPath: "token",
          },
        },
        { fetchImpl: fakeFetch },
      ),
    (err: Error) => {
      assert.match(err.message, /Preflight API login failed.*401 Unauthorized.*invalid credentials/);
      assert.doesNotMatch(err.message, /secret_key_99/);
      return true;
    },
  );
});

test("redactSecrets sorts unique secrets by descending length so shorter substrings do not partially redact longer ones", () => {
  const input =
    "raw=tok_longer_secret_xyz shorter=tok encoded=a%2Bb%2Fc partial=a+b";
  const redacted = redactSecrets(input, [
    "tok",
    "tok_longer_secret_xyz",
    "a+b",
    "a+b/c",
    "",
    "tok",
  ]);
  assert.equal(
    redacted,
    "raw=[REDACTED] shorter=[REDACTED] encoded=[REDACTED] partial=[REDACTED]",
  );
  assert.doesNotMatch(redacted, /_longer_secret_xyz/);
  assert.doesNotMatch(redacted, /%2Fc/);
});

test("runPreflight api mode redacts interpolated endpoint, header, and body secrets from non-2xx response snippet", async () => {
  const fakeFetch: typeof fetch = async () =>
    new Response(
      "rejected endpoint=url-secret-123 header=hdr-secret-999 body=pwd+secret/1",
      { status: 403, statusText: "Forbidden" },
    );

  await assert.rejects(
    () =>
      runPreflight(
        {
          login: {
            mode: "api",
            endpoint: "https://auth.example.com/login?api_key=${URL_SECRET}",
            headers: { "X-Api-Key": "${HEADER_SECRET}" },
            body: { password: "${BODY_PASS}" },
            tokenPath: "token",
          },
        },
        {
          fetchImpl: fakeFetch,
          env: {
            URL_SECRET: "url-secret-123",
            HEADER_SECRET: "hdr-secret-999",
            BODY_PASS: "pwd+secret/1",
          },
        },
      ),
    (err: Error) => {
      assert.match(err.message, /Preflight API login failed.*403 Forbidden/);
      assert.doesNotMatch(err.message, /url-secret-123/);
      assert.doesNotMatch(err.message, /hdr-secret-999/);
      assert.doesNotMatch(err.message, /pwd\+secret\/1/);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    },
  );
});

test("runPreflight ui mode runs Maestro login flow with interpolated env", async () => {
  let seenFlow = "";
  let seenEnv: Record<string, string> | undefined;
  let seenDevice: string | undefined;
  let seenPlatform: string | undefined;

  const result = await runPreflight(
    {
      login: {
        mode: "ui",
        flowPath: "flows/preflight-login.yaml",
        env: { LOGIN_EMAIL: "${QA_EMAIL}", LOGIN_PASS: "${QA_PASS}" },
      },
    },
    {
      env: { QA_EMAIL: "qa@example.com", QA_PASS: "pass123" },
      device: "emulator-5554",
      platform: "android",
      runFlow: async (flowPath, options) => {
        seenFlow = flowPath;
        seenPlatform = options?.platform;
        seenEnv = options?.env;
        seenDevice = options?.device;
        return { passed: true, exitCode: 0, stdout: "ok", stderr: "" };
      },
    },
  );

  assert.equal(seenFlow, "flows/preflight-login.yaml");
  assert.deepEqual(seenEnv, { LOGIN_EMAIL: "qa@example.com", LOGIN_PASS: "pass123" });
  assert.equal(seenDevice, "emulator-5554");
  assert.equal(seenPlatform, "android");
  assert.deepEqual(result, { mode: "ui", env: {} });
});

test("runPreflight ui mode throws when login flow fails", async () => {
  await assert.rejects(
    () =>
      runPreflight(
        {
          login: {
            mode: "ui",
            flowPath: "flows/preflight-login.yaml",
          },
        },
        {
          runFlow: async () => ({
            passed: false,
            exitCode: 1,
            stdout: "",
            stderr: "Element login_button not found",
          }),
        },
      ),
    /Preflight UI login flow "flows\/preflight-login\.yaml" failed.*Element login_button not found/,
  );
});
