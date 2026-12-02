/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./styles.css";

import { findGroupChildrenByChildId, NavContextMenuPatchCallback } from "@api/ContextMenu";
import { isPluginEnabled } from "@api/PluginManager";
import { definePluginSettings } from "@api/Settings";
import { CopyIcon, Microphone } from "@components/Icons";
import TranslatePlugin from "@plugins/translate";
import { Devs } from "@utils/constants";
import { classNameFactory } from "@utils/css";
import { copyWithToast } from "@utils/discord";
import definePlugin, { OptionType } from "@utils/types";
import { Message, MessageAttachment } from "@vencord/discord-types";
import { MessageFlags } from "@vencord/discord-types/enums";
import { Menu, showToast, useEffect, useState } from "@webpack/common";

export const cl = classNameFactory("vc-voice-transcriber-");

const settings = definePluginSettings({
    workerUrl: {
        type: OptionType.STRING,
        description: "URL of your deployed Cloudflare Worker (see whisper-worker/README.md in the repo).",
        default: "",
        placeholder: "https://vencord-whisper.<your-subdomain>.workers.dev"
    },
    apiKey: {
        type: OptionType.STRING,
        description: "Shared secret sent as a Bearer token. Must match the Worker's AUTH_TOKEN secret. Leave empty if you did not set one.",
        default: ""
    },
    task: {
        type: OptionType.SELECT,
        description: "Keep the spoken language, or translate the audio into English.",
        options: [
            { label: "Transcribe", value: "transcribe", default: true },
            { label: "Translate to English", value: "translate" }
        ]
    },
    language: {
        type: OptionType.STRING,
        description: "Optional language hint for Whisper, e.g. \"en\" or \"de\". Leave empty to auto-detect.",
        default: "",
        placeholder: "auto"
    },
    autoTranscribe: {
        type: OptionType.BOOLEAN,
        description: "Transcribe every voice message and audio attachment as soon as it appears. This uses your Cloudflare quota automatically.",
        default: false
    },
    showOnAllAudio: {
        type: OptionType.BOOLEAN,
        description: "Also offer transcription on regular audio attachments, not just voice messages.",
        default: true
    },
    showOnVideo: {
        type: OptionType.BOOLEAN,
        description: "Also offer transcription on video attachments. The audio track is extracted in the client before it is sent.",
        default: true
    }
});

interface Transcript {
    status: "loading" | "done" | "error";
    text?: string;
    error?: string;
    /** Shown instead of "Transcribing..." while the video's audio track is being extracted */
    label?: string;
    /** Only set once the user asked the Translate plugin for a translation of the text */
    translation?: { status: "loading"; } | { status: "done"; value: Translation; };
}

/** The shape the Translate plugin hands back, without importing its types across plugin folders */
type Translation = Awaited<ReturnType<typeof TranslatePlugin.translate>>;

/** Transcripts are kept per message so they survive re-renders and scrolling. */
const transcripts = new Map<string, Transcript>();
const listeners = new Set<() => void>();

function updateTranscript(messageId: string, transcript?: Transcript) {
    if (transcript) transcripts.set(messageId, transcript);
    else transcripts.delete(messageId);

    for (const listener of listeners) listener();
}

function useTranscript(messageId: string) {
    const [, forceUpdate] = useState(0);

    useEffect(() => {
        const listener = () => forceUpdate(count => count + 1);
        listeners.add(listener);
        return () => void listeners.delete(listener);
    }, []);

    return transcripts.get(messageId);
}

function setTranslation(messageId: string, translation?: Transcript["translation"]) {
    const transcript = transcripts.get(messageId);
    if (transcript) updateTranscript(messageId, { ...transcript, translation });
}

async function translateTranscript(messageId: string, text: string) {
    setTranslation(messageId, { status: "loading" });

    try {
        setTranslation(messageId, { status: "done", value: await TranslatePlugin.translate("received", text) });
    } catch {
        // translate() already showed the failure in a toast
        setTranslation(messageId);
    }
}

function isAudioAttachment(attachment: MessageAttachment) {
    if (attachment.content_type?.startsWith("audio/")) return true;
    return /\.(ogg|oga|opus|mp3|m4a|aac|wav|flac|webm)$/i.test(attachment.filename);
}

function isVideoAttachment(attachment: MessageAttachment) {
    if (attachment.content_type?.startsWith("video/")) return true;
    return /\.(mp4|m4v|webm|mov|mkv|avi|wmv|flv|ogv|3gp)$/i.test(attachment.filename);
}

interface Transcribable {
    attachment: MessageAttachment;
    video: boolean;
}

function getTranscribableAttachment(message: Message, includeRegularAudio: boolean, includeVideo: boolean): Transcribable | undefined {
    const attachments = message.attachments ?? [];

    if (message.hasFlag(MessageFlags.IS_VOICE_MESSAGE)) {
        const attachment = attachments.find(a => a.content_type?.startsWith("audio/")) ?? attachments[0];
        if (!attachment) return;
        return { attachment, video: false };
    }

    // Checked first: a .webm without a content_type is a clip, not an audio file.
    const video = includeVideo && attachments.find(isVideoAttachment);
    if (video) return { attachment: video, video: true };

    const audio = includeRegularAudio && attachments.find(isAudioAttachment);
    return audio ? { attachment: audio, video: false } : undefined;
}

const WHISPER_SAMPLE_RATE = 16000;
// Only a fallback: the Worker reports its real MAX_AUDIO_BYTES on GET /, which is what the client uses.
const DEFAULT_MAX_AUDIO_BYTES = 24 * 1024 * 1024;

function writeAscii(view: DataView, offset: number, text: string) {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
}

async function getMaxAudioBytes(workerUrl: string, apiKey: string): Promise<number> {
    try {
        const res = await fetch(workerUrl, { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} });
        const data = await res.json() as { maxAudioBytes?: number; } | null;
        return data?.maxAudioBytes || DEFAULT_MAX_AUDIO_BYTES;
    } catch {
        return DEFAULT_MAX_AUDIO_BYTES;
    }
}

// Chromium already demuxes every container Discord serves, so decoding the file as audio is enough:
// no ffmpeg.wasm, and the OfflineAudioContext resamples to the 16 kHz Whisper wants.
async function extractAudioFromVideo(source: string, maxBytes: number): Promise<Blob> {
    const res = await fetch(source);
    if (!res.ok) throw new Error(`Failed to download the video (HTTP ${res.status}).`);

    let buffer: AudioBuffer;
    try {
        buffer = await new OfflineAudioContext(1, 1, WHISPER_SAMPLE_RATE).decodeAudioData(await res.arrayBuffer());
    } catch {
        throw new Error("The video's audio track could not be decoded (unsupported container or codec).");
    }

    const { length, numberOfChannels, sampleRate } = buffer;
    const samples = new Float32Array(length);
    for (let channel = 0; channel < numberOfChannels; channel++) {
        const data = buffer.getChannelData(channel);
        for (let i = 0; i < length; i++) samples[i] += data[i] / numberOfChannels;
    }

    // Canonical 44 byte WAV header, followed by the 16 bit mono PCM samples.
    const bytes = new Uint8Array(44 + length * 2);
    const view = new DataView(bytes.buffer);
    writeAscii(view, 0, "RIFF");
    view.setUint32(4, 36 + length * 2, true);
    writeAscii(view, 8, "WAVEfmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(view, 36, "data");
    view.setUint32(40, length * 2, true);
    for (let i = 0; i < length; i++) {
        const sample = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(44 + i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
    }

    const blob = new Blob([bytes], { type: "audio/wav" });
    if (blob.size > maxBytes) {
        const limitMb = +(maxBytes / 1024 / 1024).toFixed(1);
        throw new Error(`The video's audio track is ${(blob.size / 1024 / 1024).toFixed(1)} MB, more than the Worker's limit of ${limitMb} MB. Raise MAX_AUDIO_BYTES on the Worker to transcribe longer videos.`);
    }

    return blob;
}

async function transcribe(messageId: string, { attachment, video }: Transcribable) {
    const workerUrl = settings.store.workerUrl.trim().replace(/\/+$/, "");
    if (!workerUrl) {
        showToast({ text: "Set your Cloudflare Worker URL in the VoiceTranscriber plugin settings first.", variant: "critical" });
        updateTranscript(messageId, {
            status: "error",
            error: "No Cloudflare Worker URL configured."
        });
        return;
    }

    const source = attachment.url || attachment.proxy_url;
    if (!source) {
        updateTranscript(messageId, { status: "error", error: "This attachment has no downloadable URL." });
        return;
    }

    const { apiKey, task, language: languageSetting } = settings.store;
    const language = languageSetting.trim();

    updateTranscript(messageId, { status: "loading", label: video ? "Extracting audio..." : undefined });

    try {
        // The Worker only takes audio, so a video's track is demuxed and decoded here first.
        let audio: Blob | undefined;
        if (video) audio = await extractAudioFromVideo(source, await getMaxAudioBytes(workerUrl, apiKey));

        const res = audio
            ? await fetch(`${workerUrl}?${new URLSearchParams({
                task,
                ...(language ? { language } : {})
            })}`, {
                method: "POST",
                headers: { "Content-Type": "audio/wav", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
                body: audio
            })
            : await fetch(workerUrl, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
                },
                body: JSON.stringify({
                    url: source,
                    filename: attachment.filename,
                    task,
                    language: language || undefined
                })
            });

        const data = await res.json().catch(() => null) as { text?: string; error?: string; } | null;

        if (!res.ok)
            throw new Error(data?.error ?? `the Worker responded with HTTP ${res.status}`);

        const text = data?.text?.trim();
        if (!text)
            throw new Error("Whisper returned an empty transcription.");

        updateTranscript(messageId, { status: "done", text });
    } catch (e) {
        updateTranscript(messageId, { status: "error", error: e instanceof Error ? e.message : String(e) });
    }
}

function TranscriptionAccessory({ message }: { message: Message; }) {
    const target = getTranscribableAttachment(message, settings.store.showOnAllAudio, settings.store.showOnVideo);
    const transcript = useTranscript(message.id);

    useEffect(() => {
        if (!target || !settings.store.autoTranscribe) return;
        // Already transcribed, loading, failed, or dismissed for this message.
        if (transcripts.has(message.id)) return;

        void transcribe(message.id, target);
    }, []);

    if (!target) return null;

    if (transcript?.status === "loading") {
        return (
            <div className={cl("accessory")}>
                <Microphone width={16} height={16} className={cl("icon")} />
                <span className={cl("status")}>{transcript.label ?? "Transcribing..."}</span>
            </div>
        );
    }

    if (transcript?.status === "error") {
        return (
            <div className={cl("accessory")}>
                <span className={cl("error")}>Transcription failed: {transcript.error}</span>
                <button className={cl("button")} onClick={() => void transcribe(message.id, target)}>Retry</button>
                <button className={cl("button")} onClick={() => updateTranscript(message.id)}>Dismiss</button>
            </div>
        );
    }

    if (transcript?.status === "done") {
        const { translation } = transcript;

        return (
            <div className={cl("accessory")}>
                <Microphone width={16} height={16} className={cl("icon")} />
                <span className={cl("text")}>{transcript.text}</span>
                {translation?.status === "loading" && <span className={cl("status")}>Translating...</span>}
                {translation?.status === "done" && (
                    <>
                        <span className={cl("text")}>{translation.value.text}</span>
                        <span className={cl("status")}>(translated from {translation.value.sourceLanguage})</span>
                    </>
                )}
                <span className={cl("actions")}>
                    {isPluginEnabled(TranslatePlugin.name) && (
                        <button
                            className={cl("button")}
                            onClick={() => {
                                if (translation) setTranslation(message.id);
                                else void translateTranscript(message.id, transcript.text!);
                            }}
                        >
                            {translation ? "Hide translation" : "Translate"}
                        </button>
                    )}
                    <button className={cl("button")} onClick={() => copyWithToast(transcript.text!, "Transcription copied!")}>
                        <CopyIcon width={14} height={14} /> Copy
                    </button>
                    <button className={cl("button")} onClick={() => updateTranscript(message.id)}>Dismiss</button>
                </span>
            </div>
        );
    }

    return (
        <div className={cl("accessory")}>
            <button className={cl("button")} onClick={() => void transcribe(message.id, target)}>
                <Microphone width={16} height={16} className={cl("icon")} />
                Transcribe
            </button>
        </div>
    );
}

const messageContextMenuPatch: NavContextMenuPatchCallback = (children, { message }: { message: Message; }) => {
    if (!message) return;

    const isVoiceMessage = message.hasFlag(MessageFlags.IS_VOICE_MESSAGE);
    const target = getTranscribableAttachment(message, settings.store.showOnAllAudio, settings.store.showOnVideo);
    if (!target) return;

    const group = findGroupChildrenByChildId(["copy-text", "copy-link"], children) ?? children;

    group.push(
        <Menu.MenuItem
            id="vc-transcribe-audio"
            label={target.video ? "Transcribe Video" : isVoiceMessage ? "Transcribe Voice Message" : "Transcribe Audio"}
            leadingAccessory={{ type: "icon", icon: Microphone }}
            action={() => void transcribe(message.id, target)}
        />
    );
};

export default definePlugin({
    name: "VoiceTranscriber",
    description: "Transcribes voice messages and audio or video attachments inline with your own Cloudflare Workers AI Whisper Large worker.",
    tags: ["Voice", "Utility"],
    authors: [Devs.localAuthor],
    searchTerms: ["Whisper", "speech to text", "speech recognition", "transcription", "video", "Cloudflare"],
    settings,

    contextMenus: {
        "message": messageContextMenuPatch
    },

    renderMessageAccessory: props => <TranscriptionAccessory message={props.message} />,

    messagePopoverButton: {
        icon: Microphone,
        render(message) {
            const target = getTranscribableAttachment(message, settings.store.showOnAllAudio, settings.store.showOnVideo);
            if (!target) return null;

            return {
                label: transcripts.has(message.id) ? "Transcribe Again" : "Transcribe",
                icon: Microphone,
                onClick: () => void transcribe(message.id, target)
            };
        }
    }
});
