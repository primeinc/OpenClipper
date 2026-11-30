import { invoke } from "@tauri-apps/api/core";
import { assertCloudOperation, type CloudOperationPermit } from "./project-cloud-privacy.service";
import type {
  Transcription,
  TranscriptionSegment,
  TranscriptionWord,
} from "./types/transcription.types";
import type { CloudTranscriptionProvider } from "./transcription-api-keys.service";
import type { PreparedCloudAudioChunk } from "./cloud-transcribe-audio.util";

import {
  DEFAULT_GROQ_WHISPER_MODEL,
  type GroqWhisperModel,
} from "./groq-whisper-models.util";

export const GROQ_WHISPER_MODEL = DEFAULT_GROQ_WHISPER_MODEL;
export const OPENROUTER_WHISPER_MODEL = "openai/whisper-large-v3-turbo";
export const GROQ_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
interface CloudWhisperWord {
  word: string;
  start: number;
  end: number;
}

export interface CloudWhisperResponse {
  language?: string;
  text?: string;
  words?: CloudWhisperWord[];
}

function assertWordTimestamps(words: CloudWhisperWord[] | undefined): void {
  if (!words?.length) {
    throw new Error("Cloud transcription returned no word timestamps.");
  }
  const hasTimestamps = words.some(
    (word) => Number.isFinite(word.start) && Number.isFinite(word.end),
  );
  if (!hasTimestamps) {
    throw new Error("Cloud transcription returned invalid word timestamps.");
  }
}

export function mapCloudWhisperResponseToTranscription(
  response: CloudWhisperResponse,
  mediaFileId: string,
  engine: CloudTranscriptionProvider,
  timeOffsetSec = 0,
): Transcription {
  assertWordTimestamps(response.words);
  const words: TranscriptionWord[] = (response.words ?? []).map((word) => ({
    text: word.word,
    startTime: word.start + timeOffsetSec,
    endTime: word.end + timeOffsetSec,
  }));
  const segments: TranscriptionSegment[] = words.map((word) => ({
    id: crypto.randomUUID(),
    startTime: word.startTime,
    endTime: word.endTime,
    text: word.text,
  }));
  return {
    id: crypto.randomUUID(),
    mediaFileId,
    language: response.language,
    engine,
    segments,
    words,
  };
}

export function mergeCloudChunkTranscriptions(
  chunks: Transcription[],
): Transcription {
  if (!chunks.length) {
    throw new Error("Cloud transcription returned no chunks.");
  }
  const words = chunks
    .flatMap((chunk) => chunk.words ?? [])
    .sort((left, right) => left.startTime - right.startTime);
  const segments: TranscriptionSegment[] = words.map((word) => ({
    id: crypto.randomUUID(),
    startTime: word.startTime,
    endTime: word.endTime,
    text: word.text,
  }));
  return {
    id: crypto.randomUUID(),
    mediaFileId: chunks[0]!.mediaFileId,
    language: chunks.find((chunk) => chunk.language)?.language,
    engine: chunks[0]!.engine,
    segments,
    words,
  };
}

async function transcribeWithCloudProvider(
  permit: CloudOperationPermit,
  provider: CloudTranscriptionProvider,
  audioBytes: Uint8Array,
  mediaFileId: string,
  options?: {
    signal?: AbortSignal;
    timeOffsetSec?: number;
    groqModel?: GroqWhisperModel;
    onProgress?: (phase: "uploading" | "waiting", ratio: number) => void;
  },
): Promise<Transcription> {
  if (!audioBytes.byteLength) {
    throw new Error("Transcription audio is empty.");
  }
  if (provider === "groq" && audioBytes.byteLength > GROQ_MAX_UPLOAD_BYTES) {
    throw new Error(
      `Audio file is too large for Groq (${Math.ceil(audioBytes.byteLength / (1024 * 1024))} MB). Maximum is 25 MB.`,
    );
  }

  assertCloudOperation(permit, provider, "transcription");
  options?.onProgress?.("uploading", 0.1);
  const payload = await invoke<CloudWhisperResponse>("cloud_transcribe_chunk", audioBytes, {
    headers: {
      "x-clipper-cloud-token": permit.token,
      "x-clipper-cloud-model": provider === "groq"
        ? options?.groqModel ?? GROQ_WHISPER_MODEL : OPENROUTER_WHISPER_MODEL,
    },
  });
  assertCloudOperation(permit, provider, "transcription");
  options?.onProgress?.("waiting", 1);
  return mapCloudWhisperResponseToTranscription(
    payload,
    mediaFileId,
    provider,
    options?.timeOffsetSec ?? 0,
  );
}

export async function transcribeCloudAudioChunks(
  permit: CloudOperationPermit,
  provider: CloudTranscriptionProvider,
  chunks: PreparedCloudAudioChunk[],
  mediaFileId: string,
  options?: {
    signal?: AbortSignal;
    groqModel?: GroqWhisperModel;
    onProgress?: (
      phase: "uploading" | "waiting",
      ratio: number,
      chunkIndex: number,
      chunkCount: number,
    ) => void;
  },
): Promise<Transcription> {
  assertCloudOperation(permit, provider, "transcription");
  if (!chunks.length) {
    throw new Error("No cloud audio chunks were prepared.");
  }
  const chunkCount = chunks.length;
  const transcriptions: Transcription[] = [];
  for (const chunk of chunks) {
    if (options?.signal?.aborted) {
      throw new DOMException("Conversion aborted", "AbortError");
    }
    const transcription = await transcribeWithCloudProvider(
      permit,
      provider,
      chunk.bytes,
      mediaFileId,
      {
        signal: options?.signal,
        timeOffsetSec: chunk.startSec,
        groqModel: options?.groqModel,
        onProgress: (phase, ratio) => {
          const overall =
            (chunk.index + ratio) / chunkCount;
          options?.onProgress?.(phase, overall, chunk.index, chunkCount);
        },
      },
    );
    transcriptions.push(transcription);
  }
  return mergeCloudChunkTranscriptions(transcriptions);
}
