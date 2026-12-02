import assert from 'node:assert/strict';
import test from 'node:test';

import { createVoiceBackendFetch, createVoiceService } from '../voice.service.js';

const defaults = {
  baseUrl: 'https://voice.example/v1',
  apiKey: 'server-key',
  sttModel: 'whisper-1',
  ttsModel: 'tts-1',
  ttsVoice: 'alloy',
};

test('reports whether the server-controlled backend is configured', () => {
  const service = createVoiceService({
    defaults: { ...defaults, baseUrl: '' },
    timeoutMs: 1_000,
    fetchBackend: async () => {
      throw new Error('fetch should not run');
    },
  });

  assert.deepEqual(service.getHealth(), { configured: false });
});

test('transcribes with injected fetch and request-level credential/model overrides', async () => {
  let requestedUrl = '';
  let requestedOptions: RequestInit | undefined;
  const service = createVoiceService({
    defaults,
    timeoutMs: 1_000,
    fetchBackend: async (url, options) => {
      requestedUrl = url;
      requestedOptions = options;
      return new Response(JSON.stringify({ text: 'hello' }), { status: 200 });
    },
  });

  const result = await service.transcribe({
    audio: {
      bytes: Buffer.from('audio'),
      mimeType: 'audio/webm',
      fileName: 'recording.webm',
    },
    overrides: { apiKey: 'request-key', sttModel: 'custom-whisper' },
  });

  assert.deepEqual(result, { ok: true, value: { text: 'hello' } });
  assert.equal(requestedUrl, 'https://voice.example/v1/audio/transcriptions');
  assert.ok(requestedOptions, 'fetchBackend should receive request options');
  assert.equal((requestedOptions.headers as Record<string, string>).Authorization, 'Bearer request-key');
  assert.equal((requestedOptions.body as FormData).get('model'), 'custom-whisper');
});

test('forwards the explicit TTS format and maps backend authentication failures', async () => {
  let requestBody = '';
  const service = createVoiceService({
    defaults,
    timeoutMs: 1_000,
    fetchBackend: async (_url, options) => {
      requestBody = String(options.body);
      return new Response('unauthorized', { status: 401 });
    },
  });

  const result = await service.synthesizeSpeech({
    text: 'Read this',
    overrides: { ttsFormat: 'wav' },
  });

  assert.deepEqual(JSON.parse(requestBody), {
    model: 'tts-1',
    voice: 'alloy',
    input: 'Read this',
    response_format: 'wav',
  });
  assert.deepEqual(result, {
    ok: false,
    status: 502,
    error: 'Voice backend rejected the request (check the API key).',
  });
});

test('blocks link-local metadata destinations before calling the fetch adapter', async () => {
  let fetchCalls = 0;
  for (const host of [
    '169.254.169.254',
    '2852039166',
    '[::ffff:169.254.169.254]',
    '[64:ff9b::a9fe:a9fe]',
    '[::169.254.169.254]',
    '[2002:a9fe:a9fe::1]',
    '[fd00:ec2::254]',
  ]) {
    const service = createVoiceService({
      defaults: { ...defaults, baseUrl: `http://${host}/latest` },
      timeoutMs: 1_000,
      fetchBackend: async () => {
        fetchCalls += 1;
        return new Response();
      },
    });

    const result = await service.synthesizeSpeech({ text: 'hello', overrides: {} });
    assert.deepEqual(result, { ok: false, status: 400, error: 'Invalid voice backend URL.' }, host);
  }
  assert.equal(fetchCalls, 0);
});

test('relays audio and refuses other content types from the backend', async () => {
  const synthesize = (contentType: string) => createVoiceService({
    defaults: { ...defaults, baseUrl: 'http://127.0.0.1:8000/v1' },
    timeoutMs: 1_000,
    fetchBackend: async () => new Response('bytes', { headers: { 'Content-Type': contentType } }),
  }).synthesizeSpeech({ text: 'hello', overrides: {} });

  for (const contentType of ['audio/mpeg', 'Audio/WAV; rate=24000', 'application/octet-stream']) {
    const result = await synthesize(contentType);
    assert.equal(result.ok && result.value.contentType, contentType);
  }
  for (const contentType of ['text/html', 'image/svg+xml', 'application/json']) {
    assert.deepEqual(await synthesize(contentType), {
      ok: false, status: 502, error: 'The voice backend did not return audio.',
    });
  }
});

test('a backend that stalls in the middle of its body is timed out, a slow one is not', async () => {
  const bodyOf = (chunkDelaysMs: number[], signal: AbortSignal) => new ReadableStream<Uint8Array>({
    async start(controller) {
      signal.addEventListener('abort', () => controller.error(signal.reason));
      for (const delayMs of chunkDelaysMs) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (signal.aborted) return;
        controller.enqueue(new TextEncoder().encode('x'));
      }
      // Never closed when the last delay is the stall under test.
      if (chunkDelaysMs.at(-1) !== 0) controller.close();
    },
  });
  const transcribe = (chunkDelaysMs: number[]) => createVoiceService({
    defaults,
    timeoutMs: 150,
    fetchBackend: createVoiceBackendFetch(150, (async (_url: unknown, options: RequestInit) =>
      new Response(bodyOf(chunkDelaysMs, options.signal!))) as typeof fetch),
  }).transcribe({
    audio: { bytes: Buffer.from('audio'), mimeType: 'audio/webm', fileName: 'recording.webm' },
    overrides: {},
  });

  const stalled = await transcribe([10, 0]);
  assert.equal(stalled.ok, false);
  assert.equal(!stalled.ok && stalled.status, 504);

  // Longer than the timeout in total, never idle for that long.
  assert.deepEqual(await transcribe([60, 60, 60, 60]), { ok: true, value: { text: 'xxxx' } });
});
