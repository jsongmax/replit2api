import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

type RecordedRequest = {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
};

const localUpstreamRequests: RecordedRequest[] = [];
const friendRequests: RecordedRequest[] = [];

let localUpstreamServer: http.Server | undefined;
let friendServer: http.Server | undefined;
let apiServer: http.Server | undefined;
let apiBaseUrl = "";
let friendBaseUrl = "";
let tempCwd = "";
let originalCwd = process.cwd();

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

async function startServer(server: http.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address");
  }
  return address.port;
}

test.before(async () => {
  const originalSetInterval = global.setInterval;
  const originalSetTimeout = global.setTimeout;

  global.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    const timer = originalSetInterval(handler, timeout, ...args);
    (timer as NodeJS.Timeout).unref?.();
    return timer;
  }) as typeof setInterval;

  global.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    const timer = originalSetTimeout(handler, timeout, ...args);
    (timer as NodeJS.Timeout).unref?.();
    return timer;
  }) as typeof setTimeout;

  tempCwd = await mkdtemp(path.join(tmpdir(), "replit2api-proxy-test-"));
  originalCwd = process.cwd();
  process.chdir(tempCwd);

  process.env.PROXY_API_KEY = "sk-replit-test-key";
  process.env.AI_INTEGRATIONS_OPENAI_API_KEY = "local-openai-key";
  process.env.AI_INTEGRATIONS_GEMINI_API_KEY = "local-gemini-key";

  localUpstreamServer = http.createServer(async (req, res) => {
    const body = await readBody(req);
    localUpstreamRequests.push({
      method: req.method ?? "GET",
      path: req.url ?? "/",
      headers: req.headers,
      body,
    });

    switch (req.url) {
      case "/responses": {
        const request = JSON.parse(body.toString("utf8")) as { stream?: boolean };
        if (request.stream) {
          res.statusCode = 200;
          res.setHeader("content-type", "text/event-stream");
          res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "stream " })}\n\n`);
          res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok", usage: { input_tokens: 7, output_tokens: 8, total_tokens: 15 } })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        return sendJson(res, 200, {
          id: "resp_local_123",
          object: "response",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "local response ok" }],
            },
          ],
          usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
        });
      }
      case "/embeddings":
        return sendJson(res, 200, {
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }],
          model: "text-embedding-3-small",
          usage: { prompt_tokens: 2, total_tokens: 2 },
        });
      case "/images/generations":
        return sendJson(res, 200, {
          created: 1700000000,
          data: [{ b64_json: "ZmFrZS1pbWFnZQ==" }],
        });
      case "/images/edits":
        return sendJson(res, 200, {
          created: 1700000001,
          data: [{ b64_json: "RURJVEVEX0lNQUdF" }],
        });
      case "/audio/transcriptions":
        return sendJson(res, 200, { text: "transcribed locally" });
      case "/audio/translations":
        return sendJson(res, 200, { text: "translated locally" });
      case "/audio/speech":
        res.statusCode = 200;
        res.setHeader("content-type", "audio/mpeg");
        res.end(Buffer.from("FAKE_MP3_DATA"));
        return;
      case "/v1beta/models/gemini-2.5-flash:generateContent":
      case "/v1/models/gemini-2.5-flash:generateContent":
        return sendJson(res, 200, {
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: "gemini native ok" }],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 4,
            candidatesTokenCount: 5,
            totalTokenCount: 9,
          },
        });
      case "/v1beta/models/gemini-2.5-flash:streamGenerateContent":
      case "/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse":
      case "/v1/models/gemini-2.5-flash:streamGenerateContent":
      case "/v1/models/gemini-2.5-flash:streamGenerateContent?alt=sse":
        res.statusCode = 200;
        res.setHeader("content-type", "text/event-stream");
        res.write(`data: ${JSON.stringify({
          candidates: [
            {
              content: { role: "model", parts: [{ text: "gemini " }] },
            },
          ],
        })}\n\n`);
        res.write(`data: ${JSON.stringify({
          candidates: [
            {
              content: { role: "model", parts: [{ text: "stream" }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 3,
            candidatesTokenCount: 4,
            totalTokenCount: 7,
          },
        })}\n\n`);
        res.end();
        return;
      default:
        return sendJson(res, 404, { error: `Unhandled local upstream path: ${req.url}` });
    }
  });

  friendServer = http.createServer(async (req, res) => {
    const body = await readBody(req);
    friendRequests.push({
      method: req.method ?? "GET",
      path: req.url ?? "/",
      headers: req.headers,
      body,
    });

    switch (req.url) {
      case "/api/v1/responses":
        if (body.length > 0) {
          const request = JSON.parse(body.toString("utf8")) as { stream?: boolean };
          if (request.stream) {
            res.statusCode = 200;
            res.setHeader("content-type", "text/event-stream");
            res.write(`data: ${JSON.stringify({
              type: "response.output_text.delta",
              delta: "friend ",
            })}\n\n`);
            res.write(`data: ${JSON.stringify({
              type: "response.output_text.delta",
              delta: "stream",
              usage: { input_tokens: 9, output_tokens: 10, total_tokens: 19 },
            })}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
        }
        return sendJson(res, 200, {
          id: "resp_friend_123",
          object: "response",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "friend response ok" }],
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 },
        });
      case "/api/v1/audio/speech":
        res.statusCode = 200;
        res.setHeader("content-type", "audio/wav");
        res.end(Buffer.from("FRIEND_WAV_DATA"));
        return;
      case "/api/v1/messages":
        if (body.length > 0) {
          const request = JSON.parse(body.toString("utf8")) as { stream?: boolean };
          if (request.stream) {
            res.statusCode = 200;
            res.setHeader("content-type", "text/event-stream");
            res.write(`event: message_start\ndata: ${JSON.stringify({
              type: "message_start",
              message: { usage: { input_tokens: 11 } },
            })}\n\n`);
            res.write(`event: content_block_delta\ndata: ${JSON.stringify({
              type: "content_block_delta",
              delta: { type: "text_delta", text: "friend claude" },
            })}\n\n`);
            res.write(`event: message_delta\ndata: ${JSON.stringify({
              type: "message_delta",
              usage: { output_tokens: 12 },
            })}\n\n`);
            res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
            res.end();
            return;
          }
        }
        return sendJson(res, 200, {
          id: "msg_friend_123",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "friend claude ok" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 6, output_tokens: 7 },
        });
      default:
        return sendJson(res, 404, { error: `Unhandled friend path: ${req.url}` });
    }
  });

  const localUpstreamPort = await startServer(localUpstreamServer);
  const friendPort = await startServer(friendServer);
  process.env.AI_INTEGRATIONS_OPENAI_BASE_URL = `http://127.0.0.1:${localUpstreamPort}`;
  process.env.AI_INTEGRATIONS_GEMINI_BASE_URL = `http://127.0.0.1:${localUpstreamPort}`;
  friendBaseUrl = `http://127.0.0.1:${friendPort}`;

  const appModule = await import(
    `${pathToFileURL(
      path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../src/app.ts",
      ),
    ).href}?t=${Date.now()}`
  );

  apiServer = (appModule.default as http.RequestListener).listen(0, "127.0.0.1");
  const apiPort = await startServer(apiServer);
  apiBaseUrl = `http://127.0.0.1:${apiPort}`;
});

test.after(async () => {
  delete process.env.FRIEND_PROXY_URL;
  if (apiServer) {
    apiServer.close();
    await once(apiServer, "close");
  }
  if (friendServer) {
    friendServer.close();
    await once(friendServer, "close");
  }
  if (localUpstreamServer) {
    localUpstreamServer.close();
    await once(localUpstreamServer, "close");
  }
  process.chdir(originalCwd);
  if (tempCwd) {
    await rm(tempCwd, { recursive: true, force: true });
  }
});

test.beforeEach(() => {
  delete process.env.FRIEND_PROXY_URL;
  localUpstreamRequests.length = 0;
  friendRequests.length = 0;
});

test("POST /v1/responses proxies to the local OpenAI-compatible upstream", async () => {
  const response = await fetch(`${apiBaseUrl}/v1/responses`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-5.2",
      input: "Say hi",
    }),
  });

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.id, "resp_local_123");
  assert.equal(localUpstreamRequests.at(-1)?.path, "/responses");
  assert.equal(
    localUpstreamRequests.at(-1)?.headers.authorization,
    "Bearer local-openai-key",
  );
});

test("POST /v1/embeddings proxies embedding requests", async () => {
  const response = await fetch(`${apiBaseUrl}/v1/embeddings`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "text-embedding-3-small",
      input: "hello embeddings",
    }),
  });

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.data[0]?.object, "embedding");
  assert.equal(localUpstreamRequests.at(-1)?.path, "/embeddings");
});

test("GET /v1/models accepts x-goog-api-key authentication", async () => {
  const response = await fetch(`${apiBaseUrl}/v1/models`, {
    headers: {
      "x-goog-api-key": "sk-replit-test-key",
    },
  });

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.object, "list");
  const modelIds = new Set((data.data as Array<{ id: string }>).map((item) => item.id));
  assert.ok(modelIds.has("claude-opus-4-7"));
  assert.ok(modelIds.has("claude-opus-4-7-thinking"));
  assert.ok(modelIds.has("claude-opus-4-7-thinking-visible"));
});

test("GET /v1/models accepts ?key= query authentication", async () => {
  const response = await fetch(`${apiBaseUrl}/v1/models?key=sk-replit-test-key`);

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.object, "list");
});

test("POST /v1/responses rejects Claude models with a clear 400", async () => {
  const response = await fetch(`${apiBaseUrl}/v1/responses`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      input: "hi",
    }),
  });

  assert.equal(response.status, 400);
  const data = await response.json();
  assert.match(data.error.message, /not available for Claude models/i);
  assert.equal(localUpstreamRequests.length, 0);
  assert.equal(friendRequests.length, 0);
});

test("POST /v1/responses relays streaming SSE responses", async () => {
  const response = await fetch(`${apiBaseUrl}/v1/responses`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-5.2",
      input: "Stream please",
      stream: true,
    }),
  });

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/i);
  const body = await response.text();
  assert.match(body, /response\.output_text\.delta/);
  assert.match(body, /stream /);
  assert.match(body, /\[DONE\]/);
  assert.equal(localUpstreamRequests.at(-1)?.path, "/responses");
});

test("streaming /v1/responses records usage stats from SSE payloads", async () => {
  await fetch(`${apiBaseUrl}/v1/admin/stats/reset`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
    },
  });

  const response = await fetch(`${apiBaseUrl}/v1/responses`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-5.2",
      input: "Stream stats please",
      stream: true,
    }),
  });
  assert.equal(response.status, 200);
  await response.text();

  const statsResponse = await fetch(`${apiBaseUrl}/v1/stats`, {
    headers: {
      authorization: "Bearer sk-replit-test-key",
    },
  });
  const stats = await statsResponse.json();
  assert.equal(stats.stats.local.promptTokens, 7);
  assert.equal(stats.stats.local.completionTokens, 8);
});

test("POST /v1/images/generations proxies image generation requests", async () => {
  const response = await fetch(`${apiBaseUrl}/v1/images/generations`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-image-1",
      prompt: "a watercolor cat",
    }),
  });

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.data[0]?.b64_json, "ZmFrZS1pbWFnZQ==");
  assert.equal(localUpstreamRequests.at(-1)?.path, "/images/generations");
});

test("POST /v1/images/edits forwards multipart image edit uploads", async () => {
  const form = new FormData();
  form.set("model", "gpt-image-1");
  form.set("prompt", "make it sunset");
  form.set(
    "image",
    new File([Buffer.from("fake png")], "sample.png", { type: "image/png" }),
  );

  const response = await fetch(`${apiBaseUrl}/v1/images/edits`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
    },
    body: form,
  });

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.data[0]?.b64_json, "RURJVEVEX0lNQUdF");
  assert.equal(localUpstreamRequests.at(-1)?.path, "/images/edits");
  assert.match(
    localUpstreamRequests.at(-1)?.headers["content-type"] ?? "",
    /multipart\/form-data/i,
  );
});

test("POST /v1/images/edits rejects requests without an image file", async () => {
  const form = new FormData();
  form.set("model", "gpt-image-1");
  form.set("prompt", "make it sunset");

  const response = await fetch(`${apiBaseUrl}/v1/images/edits`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
    },
    body: form,
  });

  assert.equal(response.status, 400);
  const data = await response.json();
  assert.match(data.error.message, /image file/i);
  assert.equal(localUpstreamRequests.length, 0);
});

test("POST /v1beta/models/:model:generateContent proxies Gemini native requests", async () => {
  const response = await fetch(
    `${apiBaseUrl}/v1beta/models/gemini-2.5-flash:generateContent`,
    {
      method: "POST",
      headers: {
        "x-goog-api-key": "sk-replit-test-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "hello gemini" }] }],
      }),
    },
  );

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.candidates[0]?.content?.parts[0]?.text, "gemini native ok");
  assert.equal(
    localUpstreamRequests.at(-1)?.path,
    "/v1beta/models/gemini-2.5-flash:generateContent",
  );
  assert.equal(
    localUpstreamRequests.at(-1)?.headers["x-goog-api-key"],
    "local-gemini-key",
  );
});

test("POST /v1/models/:model:streamGenerateContent proxies Gemini native SSE", async () => {
  const response = await fetch(
    `${apiBaseUrl}/v1/models/gemini-2.5-flash:streamGenerateContent`,
    {
      method: "POST",
      headers: {
        authorization: "Bearer sk-replit-test-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "stream gemini" }] }],
      }),
    },
  );

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/i);
  const body = await response.text();
  assert.match(body, /gemini /);
  assert.match(body, /stream/);
  assert.equal(
    localUpstreamRequests.at(-1)?.path,
    "/v1/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
  );
});

test("Gemini native streaming records usage stats from SSE payloads", async () => {
  await fetch(`${apiBaseUrl}/v1/admin/stats/reset`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
    },
  });

  const response = await fetch(
    `${apiBaseUrl}/v1/models/gemini-2.5-flash:streamGenerateContent`,
    {
      method: "POST",
      headers: {
        authorization: "Bearer sk-replit-test-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "stream gemini" }] }],
      }),
    },
  );
  assert.equal(response.status, 200);
  await response.text();

  const statsResponse = await fetch(`${apiBaseUrl}/v1/stats`, {
    headers: {
      authorization: "Bearer sk-replit-test-key",
    },
  });
  const stats = await statsResponse.json();
  assert.equal(stats.stats.local.promptTokens, 3);
  assert.equal(stats.stats.local.completionTokens, 4);
});

test("POST /v1/audio/transcriptions forwards multipart uploads", async () => {
  const form = new FormData();
  form.set("model", "gpt-4o-mini-transcribe");
  form.set(
    "file",
    new File([Buffer.from("fake wav")], "sample.wav", { type: "audio/wav" }),
  );

  const response = await fetch(`${apiBaseUrl}/v1/audio/transcriptions`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
    },
    body: form,
  });

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.text, "transcribed locally");
  assert.equal(localUpstreamRequests.at(-1)?.path, "/audio/transcriptions");
  assert.match(
    localUpstreamRequests.at(-1)?.headers["content-type"] ?? "",
    /multipart\/form-data/i,
  );
});

test("POST /v1/audio/transcriptions rejects requests without a file upload", async () => {
  const form = new FormData();
  form.set("model", "gpt-4o-mini-transcribe");

  const response = await fetch(`${apiBaseUrl}/v1/audio/transcriptions`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
    },
    body: form,
  });

  assert.equal(response.status, 400);
  const data = await response.json();
  assert.match(data.error.message, /audio file/i);
  assert.equal(localUpstreamRequests.length, 0);
});

test("POST /v1/audio/translations forwards multipart uploads", async () => {
  const form = new FormData();
  form.set("model", "whisper-1");
  form.set(
    "file",
    new File([Buffer.from("fake wav")], "sample.wav", { type: "audio/wav" }),
  );

  const response = await fetch(`${apiBaseUrl}/v1/audio/translations`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
    },
    body: form,
  });

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.text, "translated locally");
  assert.equal(localUpstreamRequests.at(-1)?.path, "/audio/translations");
  assert.match(
    localUpstreamRequests.at(-1)?.headers["content-type"] ?? "",
    /multipart\/form-data/i,
  );
});

test("POST /v1/audio/speech relays binary audio responses", async () => {
  const response = await fetch(`${apiBaseUrl}/v1/audio/speech`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-4o-mini-tts",
      input: "hello audio",
      voice: "alloy",
    }),
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "audio/mpeg");
  const body = Buffer.from(await response.arrayBuffer()).toString("utf8");
  assert.equal(body, "FAKE_MP3_DATA");
  assert.equal(localUpstreamRequests.at(-1)?.path, "/audio/speech");
});

test("POST /v1/images/generations rejects Gemini models with a clear 400", async () => {
  const response = await fetch(`${apiBaseUrl}/v1/images/generations`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "gemini-2.5-flash",
      prompt: "draw a cat",
    }),
  });

  assert.equal(response.status, 400);
  const data = await response.json();
  assert.match(data.error.message, /not available for Gemini models/i);
  assert.equal(localUpstreamRequests.length, 0);
});

test("POST /v1/embeddings rejects non-embedding models with a clear 400", async () => {
  const response = await fetch(`${apiBaseUrl}/v1/embeddings`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-5.2",
      input: "wrong model",
    }),
  });

  assert.equal(response.status, 400);
  const data = await response.json();
  assert.match(data.error.message, /embedding model/i);
  assert.equal(localUpstreamRequests.length, 0);
});

test("POST /v1/audio/translations rejects unsupported translation models", async () => {
  const form = new FormData();
  form.set("model", "gpt-4o-mini-transcribe");
  form.set(
    "file",
    new File([Buffer.from("fake wav")], "sample.wav", { type: "audio/wav" }),
  );

  const response = await fetch(`${apiBaseUrl}/v1/audio/translations`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
    },
    body: form,
  });

  assert.equal(response.status, 400);
  const data = await response.json();
  assert.match(data.error.message, /translation model/i);
  assert.equal(localUpstreamRequests.length, 0);
});

test("POST /v1/audio/transcriptions rejects disabled transcription models", async () => {
  await fetch(`${apiBaseUrl}/v1/admin/models`, {
    method: "PATCH",
    headers: {
      authorization: "Bearer sk-replit-test-key",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      ids: ["gpt-4o-mini-transcribe"],
      enabled: false,
    }),
  });
  try {
    const form = new FormData();
    form.set("model", "gpt-4o-mini-transcribe");
    form.set(
      "file",
      new File([Buffer.from("fake wav")], "sample.wav", { type: "audio/wav" }),
    );

    const response = await fetch(`${apiBaseUrl}/v1/audio/transcriptions`, {
      method: "POST",
      headers: {
        authorization: "Bearer sk-replit-test-key",
      },
      body: form,
    });

    assert.equal(response.status, 403);
    const data = await response.json();
    assert.match(data.error.message, /disabled on this gateway/i);
  } finally {
    await fetch(`${apiBaseUrl}/v1/admin/models`, {
      method: "PATCH",
      headers: {
        authorization: "Bearer sk-replit-test-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ids: ["gpt-4o-mini-transcribe"],
        enabled: true,
      }),
    });
  }
});

test("POST /v1/audio/translations rejects disabled translation models", async () => {
  await fetch(`${apiBaseUrl}/v1/admin/models`, {
    method: "PATCH",
    headers: {
      authorization: "Bearer sk-replit-test-key",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      ids: ["whisper-1"],
      enabled: false,
    }),
  });
  try {
    const form = new FormData();
    form.set("model", "whisper-1");
    form.set(
      "file",
      new File([Buffer.from("fake wav")], "sample.wav", { type: "audio/wav" }),
    );

    const response = await fetch(`${apiBaseUrl}/v1/audio/translations`, {
      method: "POST",
      headers: {
        authorization: "Bearer sk-replit-test-key",
      },
      body: form,
    });

    assert.equal(response.status, 403);
    const data = await response.json();
    assert.match(data.error.message, /disabled on this gateway/i);
  } finally {
    await fetch(`${apiBaseUrl}/v1/admin/models`, {
      method: "PATCH",
      headers: {
        authorization: "Bearer sk-replit-test-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ids: ["whisper-1"],
        enabled: true,
      }),
    });
  }
});

test("POST /v1/audio/speech rejects non-tts models with a clear 400", async () => {
  const response = await fetch(`${apiBaseUrl}/v1/audio/speech`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-4o-mini-transcribe",
      input: "not valid",
      voice: "alloy",
    }),
  });

  assert.equal(response.status, 400);
  const data = await response.json();
  assert.match(data.error.message, /text-to-speech model/i);
  assert.equal(localUpstreamRequests.length, 0);
});

test("POST /v1/responses uses a friend proxy when one is configured", async () => {
  process.env.FRIEND_PROXY_URL = friendBaseUrl;

  const response = await fetch(`${apiBaseUrl}/v1/responses`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-5.2",
      input: "Use friend node",
    }),
  });

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.id, "resp_friend_123");
  assert.equal(friendRequests.at(-1)?.path, "/api/v1/responses");
  assert.equal(
    friendRequests.at(-1)?.headers.authorization,
    "Bearer sk-replit-test-key",
  );
  assert.equal(localUpstreamRequests.length, 0);
});

test("friend proxy streaming /v1/responses records usage stats from SSE payloads", async () => {
  process.env.FRIEND_PROXY_URL = friendBaseUrl;

  await fetch(`${apiBaseUrl}/v1/admin/stats/reset`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
    },
  });

  const response = await fetch(`${apiBaseUrl}/v1/responses`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-5.2",
      input: "friend streaming stats",
      stream: true,
    }),
  });

  assert.equal(response.status, 200);
  await response.text();

  const statsResponse = await fetch(`${apiBaseUrl}/v1/stats`, {
    headers: {
      authorization: "Bearer sk-replit-test-key",
    },
  });
  const stats = await statsResponse.json();
  const friendStats = stats.stats.FRIEND;
  assert.equal(friendStats.promptTokens, 9);
  assert.equal(friendStats.completionTokens, 10);
});

test("POST /v1/audio/speech relays binary responses from a friend proxy", async () => {
  process.env.FRIEND_PROXY_URL = friendBaseUrl;

  const response = await fetch(`${apiBaseUrl}/v1/audio/speech`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-4o-mini-tts",
      input: "friend audio",
      voice: "alloy",
    }),
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "audio/wav");
  const body = Buffer.from(await response.arrayBuffer()).toString("utf8");
  assert.equal(body, "FRIEND_WAV_DATA");
  assert.equal(friendRequests.at(-1)?.path, "/api/v1/audio/speech");
  assert.equal(localUpstreamRequests.length, 0);
});

test("POST /v1/messages uses a friend proxy when one is configured", async () => {
  process.env.FRIEND_PROXY_URL = friendBaseUrl;

  const response = await fetch(`${apiBaseUrl}/v1/messages`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 128,
      messages: [{ role: "user", content: "hello from claude client" }],
    }),
  });

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.id, "msg_friend_123");
  assert.equal(friendRequests.at(-1)?.path, "/api/v1/messages");
});

test("friend proxy streaming /v1/messages records usage stats", async () => {
  process.env.FRIEND_PROXY_URL = friendBaseUrl;

  await fetch(`${apiBaseUrl}/v1/admin/stats/reset`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
    },
  });

  const response = await fetch(`${apiBaseUrl}/v1/messages`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-replit-test-key",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 128,
      stream: true,
      messages: [{ role: "user", content: "hello from claude client" }],
    }),
  });

  assert.equal(response.status, 200);
  await response.text();

  const statsResponse = await fetch(`${apiBaseUrl}/v1/stats`, {
    headers: {
      authorization: "Bearer sk-replit-test-key",
    },
  });
  const stats = await statsResponse.json();
  const friendStats = stats.stats.FRIEND;
  assert.equal(friendStats.promptTokens, 11);
  assert.equal(friendStats.completionTokens, 12);
});
