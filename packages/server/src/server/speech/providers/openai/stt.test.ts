import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";

const { openAiConstructorOptionsMock, transcriptionsCreateMock } = vi.hoisted(() => ({
  openAiConstructorOptionsMock: vi.fn(),
  transcriptionsCreateMock: vi.fn(),
}));

vi.mock("openai", () => ({
  OpenAI: vi.fn(function OpenAI(options: unknown) {
    openAiConstructorOptionsMock(options);
    return {
      audio: {
        transcriptions: {
          create: transcriptionsCreateMock,
        },
      },
    };
  }),
}));

import { normalizePcm16lePeakGain, parsePcm16MonoWav } from "../../audio.js";
import { OpenAISTT } from "./stt.js";

async function readStreamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of stream) {
    parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(parts);
}

function makePcm16(samples: number[]): Buffer {
  const int16 = Int16Array.from(samples);
  return Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength);
}

async function readUploadStream(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    stream.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    stream.once("error", reject);
    stream.once("end", resolve);
  });
  return Buffer.concat(chunks);
}

function stubReadableTranscription(reply: unknown): Buffer[] {
  const uploaded: Buffer[] = [];
  transcriptionsCreateMock.mockImplementation(async (request: { file: NodeJS.ReadableStream }) => {
    uploaded.push(await readUploadStream(request.file));
    return reply;
  });
  return uploaded;
}

async function runSingleCommit(
  provider: OpenAISTT,
  options: { language?: string; prompt?: string; pcm16?: Buffer } = {},
) {
  const session = provider.createSession({
    logger: pino({ level: "silent" }),
    language: options.language,
    prompt: options.prompt,
  });

  const event = new Promise<{
    transcript: string;
    language?: string;
    logprobs?: unknown;
    avgLogprob?: number;
    isLowConfidence?: boolean;
  }>((resolve, reject) => {
    session.on("transcript", (payload) => {
      if (payload.isFinal) {
        resolve(payload);
      }
    });
    session.on("error", (error) => {
      reject(error instanceof Error ? error : new Error(String(error)));
    });
  });

  await session.connect();
  session.appendPcm16(options.pcm16 ?? Buffer.from([0, 0, 0, 0]));
  session.commit();
  return event;
}

describe("OpenAISTT", () => {
  afterEach(() => {
    openAiConstructorOptionsMock.mockReset();
    transcriptionsCreateMock.mockReset();
  });

  test("passes configured custom baseUrl with org and project isolation", async () => {
    stubReadableTranscription({ text: "" });
    const provider = new OpenAISTT(
      { apiKey: "sk-test", baseUrl: "https://speech.example.com/v1" },
      pino({ level: "silent" }),
    );

    await runSingleCommit(provider);

    expect(provider.id).toBe("openai");
    expect(openAiConstructorOptionsMock).toHaveBeenCalledWith({
      apiKey: "sk-test",
      baseURL: "https://speech.example.com/v1",
      organization: null,
      project: null,
    });
  });

  test.each([
    { language: "pt-BR", prompt: "Only transcribe the speaker.", expectedLanguage: "pt" },
    { language: undefined, prompt: "", expectedLanguage: undefined },
  ])(
    "sends only configured transcription hints on official gpt-transcribe: %o",
    async ({ language, prompt, expectedLanguage }) => {
      stubReadableTranscription({ text: "hello" });

      const provider = new OpenAISTT(
        { apiKey: "sk-test", model: "gpt-4o-transcribe" },
        pino({ level: "silent" }),
      );
      const result = await runSingleCommit(provider, { language, prompt });

      expect(result.transcript).toBe("hello");
      expect(transcriptionsCreateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          model: "gpt-transcribe",
          response_format: "json",
          include: ["logprobs"],
        }),
      );
      const request = transcriptionsCreateMock.mock.calls[0][0];
      expect(request).not.toHaveProperty("language");
      if (expectedLanguage) {
        expect(request.languages).toEqual([expectedLanguage]);
        expect(request.prompt).toBe(prompt);
      } else {
        expect(request).not.toHaveProperty("languages");
        expect(request).not.toHaveProperty("prompt");
      }
    },
  );

  test("declares 16 kHz sample rate and 600s batch auto-commit window", () => {
    const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));
    const session = provider.createSession({ logger: pino({ level: "silent" }) });

    expect(session.requiredSampleRate).toBe(16000);
    expect(session.preferredAutoCommitSeconds).toBe(600);
  });

  test("peak-gain normalizes quiet speech before WAV upload and keeps 16 kHz WAV header", async () => {
    const uploaded = stubReadableTranscription({ text: "quiet hello" });
    const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));

    await runSingleCommit(provider, { pcm16: makePcm16([600, -300, 0]) });

    expect(uploaded).toHaveLength(1);
    const { sampleRate, pcm16 } = parsePcm16MonoWav(uploaded[0]!);
    expect(sampleRate).toBe(16000);
    const samples = Array.from(
      new Int16Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength / 2),
    );
    expect(samples[0]).toBeGreaterThanOrEqual(19660);
    expect(samples[0]).toBeLessThanOrEqual(19662);
    expect(samples[1]).toBeLessThan(-9800);
    expect(samples[2]).toBe(0);
  });

  test("does not amplify below-threshold noise before WAV upload", async () => {
    const uploaded = stubReadableTranscription({ text: "" });
    const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));

    await runSingleCommit(provider, { pcm16: makePcm16([1, 2, -100]) });

    expect(uploaded).toHaveLength(1);
    const { sampleRate, pcm16 } = parsePcm16MonoWav(uploaded[0]!);
    expect(sampleRate).toBe(16000);
    const samples = Array.from(
      new Int16Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength / 2),
    );
    expect(samples).toEqual([1, 2, -100]);
  });

  test("accumulates multiple appended chunks in order before commit", async () => {
    const uploaded = stubReadableTranscription({ text: "chunks" });
    const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));
    const session = provider.createSession({ logger: pino({ level: "silent" }) });
    const result = new Promise<void>((resolve, reject) => {
      session.on("transcript", (event) => {
        if (event.isFinal) resolve();
      });
      session.on("error", (err) => reject(err instanceof Error ? err : new Error(String(err))));
    });

    await session.connect();
    session.appendPcm16(makePcm16([10, 20]));
    session.appendPcm16(makePcm16([30, 40]));
    session.commit();
    await result;

    expect(uploaded).toHaveLength(1);
    const { pcm16 } = parsePcm16MonoWav(uploaded[0]!);
    const samples = Array.from(
      new Int16Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength / 2),
    );
    expect(samples).toEqual([10, 20, 30, 40]);
  });

  test.each([
    "400 Audio file is too short. Minimum audio length is 0.1 seconds.",
    "Audio length does not meet minimum audio length",
  ])("finalizes the exact segment with empty text on too-short error: %s", async (errorMessage) => {
    const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));
    const session = provider.createSession({
      logger: pino({ level: "silent" }),
      language: "en",
    });

    const firstDeferred = Promise.withResolvers<{ text: string }>();
    transcriptionsCreateMock.mockImplementation(
      async (request: { file: NodeJS.ReadableStream }) => {
        const { pcm16 } = parsePcm16MonoWav(await readUploadStream(request.file));
        if (pcm16.length === 4) {
          return firstDeferred.promise;
        }
        throw new Error(errorMessage);
      },
    );

    const committed: string[] = [];
    const transcripts: Array<{
      segmentId: string;
      transcript: string;
      isFinal: boolean;
      isLowConfidence?: boolean;
    }> = [];
    const errors: unknown[] = [];

    session.on("committed", ({ segmentId }) => committed.push(segmentId));
    session.on("transcript", (event) => transcripts.push(event));
    session.on("error", (err) => errors.push(err));

    await session.connect();
    session.appendPcm16(makePcm16([600, -600]));
    session.commit();
    session.appendPcm16(makePcm16([600]));
    session.commit();

    // Second (too-short) upload finishes before the first upload completes
    await expect.poll(() => transcripts.length, { timeout: 5_000 }).toBe(1);
    expect(errors).toEqual([]);
    expect(transcripts[0]).toEqual({
      segmentId: committed[1],
      transcript: "",
      isFinal: true,
      language: "en",
      isLowConfidence: true,
    });

    firstDeferred.resolve({ text: "hello world" });
    await expect.poll(() => transcripts.length, { timeout: 5_000 }).toBe(2);
    expect(errors).toEqual([]);
    expect(transcripts[1]).toEqual(
      expect.objectContaining({
        segmentId: committed[0],
        transcript: "hello world",
        isFinal: true,
      }),
    );
  });

  test("ignores non-finite logprobs instead of averaging them into a confident transcript", async () => {
    // typeof NaN is "number", so a guard on type alone let NaN reach the
    // average; NaN < threshold is false, so the transcript passed as confident
    // and avgLogprob serialized to null downstream.
    transcriptionsCreateMock.mockImplementation(
      async (request: { file: NodeJS.ReadableStream }) => {
        await readStreamToBuffer(request.file);
        return {
          text: "garbled",
          logprobs: [
            { token: "ga", logprob: Number.NaN },
            { token: "rbled", logprob: -12 },
          ],
        };
      },
    );

    const provider = new OpenAISTT(
      { apiKey: "sk-test", model: "gpt-4o-transcribe" },
      pino({ level: "silent" }),
    );
    const session = provider.createSession({ logger: pino({ level: "silent" }) });

    const finalEvent = new Promise<{ avgLogprob?: number; isLowConfidence?: boolean }>(
      (resolve, reject) => {
        session.on("transcript", (event) => {
          if (event.isFinal) resolve(event);
        });
        session.on("error", (error) => {
          reject(error instanceof Error ? error : new Error(String(error)));
        });
      },
    );

    await session.connect();
    session.appendPcm16(Buffer.from([0, 0, 0, 0]));
    session.commit();

    const event = await finalEvent;
    expect(event.avgLogprob).toBeUndefined();
    expect(event.isLowConfidence).toBe(false);
  });

  test("produces byte-for-byte identical WAV output across 1, interleaved empty, and 4,000 chunks", async () => {
    const capturedWavs: Buffer[] = [];
    transcriptionsCreateMock.mockImplementation(
      async (request: { file: NodeJS.ReadableStream }) => {
        capturedWavs.push(await readStreamToBuffer(request.file));
        return { text: "ok" };
      },
    );

    const buildExpectedWav = (rawPcm: Buffer, sampleRate = 16000): Buffer => {
      const pcm = normalizePcm16lePeakGain(rawPcm);
      const wav = Buffer.alloc(44 + pcm.length);
      wav.write("RIFF", 0);
      wav.writeUInt32LE(36 + pcm.length, 4);
      wav.write("WAVE", 8);
      wav.write("fmt ", 12);
      wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(sampleRate, 24);
      wav.writeUInt32LE(sampleRate * 2, 28);
      wav.writeUInt16LE(2, 32);
      wav.writeUInt16LE(16, 34);
      wav.write("data", 36);
      wav.writeUInt32LE(pcm.length, 40);
      pcm.copy(wav, 44);
      return wav;
    };

    const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));
    const session = provider.createSession({ logger: pino({ level: "silent" }) });
    await session.connect();

    const waitForFinal = () =>
      new Promise<void>((resolve, reject) => {
        const onTranscript = (event: { isFinal: boolean }) => {
          if (event.isFinal) {
            resolve();
          }
        };
        session.on("transcript", onTranscript);
        session.on("error", (err) => reject(err));
      });

    // 1 chunk
    const single = Buffer.from([1, 2, 3, 4, 5, 6]);
    let done = waitForFinal();
    session.appendPcm16(single);
    session.commit();
    await done;
    expect(capturedWavs[0]?.equals(buildExpectedWav(single))).toBe(true);

    // Interleaved empty chunks
    const mixedChunks = [
      Buffer.alloc(0),
      Buffer.from([10, 20]),
      Buffer.alloc(0),
      Buffer.from([30, 40, 50, 60]),
      Buffer.alloc(0),
    ];
    done = waitForFinal();
    for (const chunk of mixedChunks) {
      session.appendPcm16(chunk);
    }
    session.commit();
    await done;
    expect(capturedWavs[1]?.equals(buildExpectedWav(Buffer.concat(mixedChunks)))).toBe(true);

    // 4,000 x 640-byte chunks
    const manyChunks: Buffer[] = [];
    for (let i = 0; i < 4000; i++) {
      const buf = Buffer.allocUnsafe(640);
      buf.fill((i * 31 + 7) & 0xff);
      buf.writeUInt16LE(i & 0xffff, 0);
      manyChunks.push(buf);
    }
    done = waitForFinal();
    for (const chunk of manyChunks) {
      session.appendPcm16(chunk);
    }
    session.commit();
    await done;
    expect(capturedWavs[2]?.equals(buildExpectedWav(Buffer.concat(manyChunks)))).toBe(true);
  });

  test("handles empty chunks, clear, close, and disconnected errors", async () => {
    const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));
    const session = provider.createSession({ logger: pino({ level: "silent" }), language: "es" });

    const errors: Error[] = [];
    const transcripts: Array<{ transcript: string; isLowConfidence?: boolean; language?: string }> =
      [];
    session.on("error", (err) => errors.push(err));
    session.on("transcript", (event) => transcripts.push(event));

    session.appendPcm16(Buffer.from([1, 2]));
    session.commit();
    expect(errors).toHaveLength(2);

    await session.connect();

    // Empty-only chunks commit emits empty transcript without calling OpenAI
    session.appendPcm16(Buffer.alloc(0));
    session.appendPcm16(Buffer.alloc(0));
    session.commit();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(transcriptionsCreateMock).not.toHaveBeenCalled();
    expect(transcripts[0]).toEqual(
      expect.objectContaining({ transcript: "", isLowConfidence: true, language: "es" }),
    );

    // clear() drops buffered audio
    session.appendPcm16(Buffer.from([1, 2, 3, 4]));
    session.clear();
    session.commit();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(transcriptionsCreateMock).not.toHaveBeenCalled();
    expect(transcripts).toHaveLength(2);

    // close() disconnects and clears buffered audio
    session.appendPcm16(Buffer.from([5, 6, 7, 8]));
    session.close();
    session.appendPcm16(Buffer.from([9, 10]));
    expect(errors).toHaveLength(3);
  });
});
