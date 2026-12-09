import { invoke } from "@tauri-apps/api/core";
import { assertCloudOperation, type CloudOperationPermit } from "./project-cloud-privacy.service";
import type {
  Transcription,
  TranscriptionSegment,
  TranscriptionWord,
} from "./types/transcription.types";
import type { CloudTranscriptionProvider } from "./transcription-api-keys.service";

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
  chunkIndex: number,
  mediaFileId: string,
  options?: {
    signal?: AbortSignal;
    groqModel?: GroqWhisperModel;
    onProgress?: (phase: "uploading" | "waiting", ratio: number) => void;
  },
): Promise<Transcription> {
  assertCloudOperation(permit, provider, "transcription");
  options?.onProgress?.("uploading", 0.1);
  const { response, startSec } = await invoke<{response: CloudWhisperResponse; startSec:number}>("cloud_transcribe_chunk", {
    token: permit.token,
    model: provider === "groq" ? options?.groqModel ?? GROQ_WHISPER_MODEL : OPENROUTER_WHISPER_MODEL,
    chunkIndex,
  });
  assertCloudOperation(permit, provider, "transcription");
  options?.onProgress?.("waiting", 1);
  return mapCloudWhisperResponseToTranscription(
    response,
    mediaFileId,
    provider,
    startSec,
  );
}

export async function transcribeCloudAudioChunks(
  permit: CloudOperationPermit,
  provider: CloudTranscriptionProvider,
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
  if (permit.chunkCount < 1) {
    throw new Error("No cloud audio chunks were prepared.");
  }
  const chunkCount = permit.chunkCount;
  const transcriptions: Transcription[] = [];
  for (let index = 0; index < chunkCount; index++) {
    if (options?.signal?.aborted) {
      throw new DOMException("Conversion aborted", "AbortError");
    }
    const transcription = await transcribeWithCloudProvider(
      permit,
      provider,
      index,
      mediaFileId,
      {
        signal: options?.signal,
        groqModel: options?.groqModel,
        onProgress: (phase, ratio) => {
          const overall =
            (index + ratio) / chunkCount;
          options?.onProgress?.(phase, overall, index, chunkCount);
        },
      },
    );
    transcriptions.push(transcription);
  }
  return mergeCloudChunkTranscriptions(transcriptions);
}
