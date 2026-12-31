import type { TaskId, MemberId } from "./ids.js";
import type { MicroUsd } from "./money.js";
import type { ModelSpec } from "./model.js";

/** Making and editing images, and turning text into speech (ADR 0053). */
export type MediaKind = "image" | "speech";

/** What one media call used, in the units its provider prices. */
export interface MediaUsage {
  readonly textInput: number;
  /** Image or audio tokens sent to the provider. */
  readonly mediaInput: number;
  readonly textOutput: number;
  /** Image or audio tokens the provider produced. */
  readonly mediaOutput: number;
  /** Audio length, for providers that price transcription by the minute. */
  readonly seconds?: number;
}

export interface MediaFile {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
}

/**
 * A provider's answer: a file, a refusal on content grounds, or no file for another reason.
 * `usage` without a file means the provider still charges for it. A call that failed without an
 * answer throws instead, and is not charged.
 */
export type MediaResult =
  | { readonly kind: "done"; readonly file: MediaFile; readonly usage?: MediaUsage | undefined }
  | { readonly kind: "refused" | "empty"; readonly usage?: MediaUsage | undefined };

export const imageShapes = ["square", "landscape", "portrait"] as const;
export type ImageShape = (typeof imageShapes)[number];

export interface ImageRequest {
  readonly prompt: string;
  readonly shape: ImageShape;
  /** The image to edit. Without it, a new one is made. */
  readonly source?: MediaFile | undefined;
}

export interface SpeechRequest {
  readonly text: string;
  /** One of the model's `voices`. */
  readonly voice: string;
}

interface MediaModel<Request> {
  readonly spec: ModelSpec;
  /** The most the call can use, reserved before it runs. */
  maxUsage(request: Request): MediaUsage;
  /** The usual use, charged when the call is stopped before the provider reports any. */
  estimateUsage(request: Request): MediaUsage;
  generate(request: Request, signal: AbortSignal): Promise<MediaResult>;
}

export type ImageModel = MediaModel<ImageRequest>;

export interface SpeechModel extends MediaModel<SpeechRequest> {
  /** The provider's standard voices, the first one the default. Cloned voices are never offered. */
  readonly voices: readonly [string, ...string[]];
}

export interface MediaServices {
  readonly image?: ImageModel | undefined;
  readonly speech?: SpeechModel | undefined;
  /** For the model: what is off here and why, when something is. */
  readonly unavailable?: string | undefined;
  readonly quote: (spec: ModelSpec, usage: MediaUsage) => MicroUsd;
}

export interface MediaOutput extends MediaFile {
  readonly filename: string;
  readonly title: string;
}

/** A call an earlier, interrupted run of the task already started. */
export interface EarlierMediaCall {
  readonly kind: MediaKind;
  readonly status: "started" | "done" | "failed";
  /** What the model was told. Empty while the call never finished. */
  readonly message: string;
  readonly output?: MediaOutput | undefined;
}

export interface MediaCallResult {
  readonly status: "done" | "failed";
  readonly message: string;
  readonly output?: MediaOutput | undefined;
  /** Set when the reply is private to the member, so only they may edit the image later. */
  readonly private?: boolean;
  /** Set when the run had read outside content before writing the prompt. */
  readonly untrusted?: boolean;
  /** A short note on what the image shows, so a later run can tell images apart. */
  readonly label?: string;
}

/** An image Carl made earlier in the thread. */
export interface SavedImage {
  readonly id: string;
  readonly label: string;
  readonly member: MemberId;
  readonly untrusted: boolean;
}

/** One thread's record of media calls and the images made in it (ADR 0053). */
export interface MediaStore {
  earlier(taskId: TaskId): Promise<readonly EarlierMediaCall[]>;
  /** Records a call before it reaches the provider, and returns its ID. */
  start(call: {
    readonly taskId: TaskId;
    readonly kind: MediaKind;
    readonly member: MemberId;
  }): Promise<string>;
  finish(id: string, result: MediaCallResult): Promise<void>;
  /** Newest last. Private images only of this member's own. */
  images(viewer: MemberId): Promise<readonly SavedImage[]>;
  image(id: string, viewer: MemberId): Promise<MediaFile | undefined>;
}
