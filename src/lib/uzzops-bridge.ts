/**
 * 🧭 UzzOPS Bridge
 *
 * Routes WhatsApp messages that UzzAI partners send to the UzzAI number to the
 * UzzOPS Copiloto (https://uzzops.uzzai.com.br/api/agent/whatsapp) instead of
 * the sales bot. UzzOPS maps phone → person, decides what to do and answers
 * with text or a Confirmar/Cancelar card; this side is transport only.
 *
 * Wire-up: NODE 2.2 in `chatbotFlow.ts`, right after the financeiro bridge
 * (2.1) and BEFORE business hours (2.5), so the Copiloto also answers at night.
 * Routed messages skip the whole pipeline: no contact row, no batching, no
 * tokens, no history on this side.
 *
 * Env (all four required; any empty = bridge off, flow unchanged):
 *   UZZOPS_AGENT_URL       — https://uzzops.uzzai.com.br/api/agent/whatsapp
 *   UZZOPS_AGENT_SECRET    — HMAC secret, same value as UZZAPP_AGENT_SECRET on UzzOPS
 *   UZZOPS_MEMBER_NUMBERS  — comma-separated partner numbers (with or without the BR 9)
 *   UZZOPS_CLIENT_ID       — clients.id of the UzzAI number; other tenants never route
 *
 * Wire contract (UzzOPS contract R00, 16/11/2026):
 *   Request:  POST JSON { from, message, button_id, message_id, kind: "text" | "audio_transcript" }
 *             headers x-uzzapp-ts (Date.now() ms) + x-uzzapp-signature
 *             (hex HMAC-SHA256 of `${ts}.${rawBody}`), rejected after 5 min.
 *   Response: { type: "text" | "interactive" | "noop", text?, buttons? }
 *             400/401/404 = configuration problem → stay silent, log only.
 *             Timeout / network / other HTTP errors → tell the partner.
 *
 * Escape hatch: a member message starting with "#bot" goes to the sales bot,
 * so the partners can still test it from their own phones.
 *
 * Files for the Hermes (07/12/2026, UzzOPS contract R01): a member's image or
 * document (photo, PDF, zip, .md, .docx) is downloaded from Meta HERE and
 * uploaded straight to the UzzOPS bucket — never through the UzzOPS function
 * (Vercel caps a request at 4.5 MB):
 *   1. POST {UZZOPS_AGENT_URL}/anexo  { from, message_id, nome, mime, tamanho }
 *      → { type: "upload", anexo_id, upload_url } or a normal reply (text/noop)
 *        when UzzOPS won't keep it (not a Hermes requester, type, size);
 *   2. PUT the bytes to upload_url (Supabase signed upload URL);
 *   3. POST {UZZOPS_AGENT_URL}/anexo/concluir { from, message_id, anexo_id, legenda }
 *      → normal reply. The caption, if any, is handled there as a message.
 * Same HMAC on both POSTs. UzzOPS decides who may send files; this side only
 * carries them.
 */

import { createHmac } from "crypto";

// errorSafe, not warnSafe: warnSafe/infoSafe are no-ops in sanitizedLogger.
import { errorSafe } from "./sanitizedLogger";
import type { ClientConfig, MessageType } from "./types";
import type { ReplyButtonsParams } from "./whatsapp/interactiveMessages";

// ── Config ─────────────────────────────────────────────────────────────────
// UzzOPS answers within ~55 s (maxDuration 60). The webhook routes run with
// maxDuration 120 so audio download + Whisper + this wait + send all fit.
export const UZZOPS_TIMEOUT_MS = 58_000;

// "#bot" alone or followed by whitespace. Not \b: in JS it treats "ã" as a
// boundary, so "#botão" would escape too.
const SALES_BOT_ESCAPE = /^#bot(?=\s|$)/i;

// 10/12/2026: also what a file FORWARDED from another chat (e.g. an agent's
// chat) gets: Meta may deliver it as a type we can't open ("unsupported"),
// so this says how to resend it as a plain document.
export const UZZOPS_UNSUPPORTED_MEDIA_TEXT =
  "Não consegui abrir isso. Se é um arquivo encaminhado de outra conversa, baixe e mande de novo como documento (📎 → Documento). Eu entendo texto, áudio, foto e arquivos como PDF, Word, planilha, zip e .md.";
export const UZZOPS_UNAVAILABLE_TEXT =
  "Não consegui falar com o Copiloto agora. Tenta de novo em instantes.";
export const UZZOPS_AUDIO_FAILED_TEXT =
  "Não consegui entender o áudio. Tenta de novo ou escreve a mensagem.";
export const UZZOPS_MEDIA_FAILED_TEXT =
  "Não consegui guardar o arquivo. Tenta mandar de novo em instantes.";

const LOG_CONTEXT = "uzzops-bridge";

export interface UzzopsBridgeEnv {
  url?: string;
  secret?: string;
  memberNumbers?: string;
  clientId?: string;
}

export const readUzzopsBridgeEnv = (): UzzopsBridgeEnv => ({
  url: process.env.UZZOPS_AGENT_URL,
  secret: process.env.UZZOPS_AGENT_SECRET,
  memberNumbers: process.env.UZZOPS_MEMBER_NUMBERS,
  clientId: process.env.UZZOPS_CLIENT_ID,
});

// ── Gate ───────────────────────────────────────────────────────────────────
const digitsOnly = (raw: string): string => raw.replace(/\D+/g, "");

/**
 * Brazilian wa_ids often come WITHOUT the mobile 9 (12 digits), while people
 * write their number WITH it (13 digits). Returns both forms so either side
 * matches. Non-BR numbers come back as-is.
 */
export const brazilPhoneVariants = (raw: string): string[] => {
  const digits = digitsOnly(raw);
  if (!digits.startsWith("55")) return [digits];
  const areaCode = digits.slice(2, 4);
  const local = digits.slice(4);
  if (local.length === 9 && local.startsWith("9")) {
    return [digits, `55${areaCode}${local.slice(1)}`];
  }
  if (local.length === 8) return [digits, `55${areaCode}9${local}`];
  return [digits];
};

const isConfigured = (env: UzzopsBridgeEnv): boolean =>
  [env.url, env.secret, env.memberNumbers, env.clientId].every(
    (value) => (value ?? "").trim().length > 0,
  );

/**
 * True only when the bridge is fully configured, the message reached the
 * UzzAI client (UZZOPS_CLIENT_ID) and the sender is on the member list.
 */
export const isUzzopsMember = (params: {
  clientId: string;
  phone: string;
  env?: UzzopsBridgeEnv;
}): boolean => {
  const env = params.env ?? readUzzopsBridgeEnv();
  if (!isConfigured(env)) return false;
  if (params.clientId !== (env.clientId ?? "").trim()) return false;

  const members = new Set(
    (env.memberNumbers ?? "")
      .split(",")
      .flatMap(brazilPhoneVariants)
      .filter((number) => number.length > 0),
  );
  return brazilPhoneVariants(params.phone).some((variant) =>
    members.has(variant),
  );
};

// ── Routing decision (pure) ────────────────────────────────────────────────
export type UzzopsRouteDecision =
  | { action: "skip" } // not a member / bridge off: normal flow
  | { action: "sales_bot" } // member typed "#bot ...": normal flow
  | { action: "ignore" } // reactions: end silently
  | { action: "unsupported_media" }
  | { action: "forward_text"; message: string }
  | { action: "forward_button"; buttonId: string }
  | { action: "forward_audio"; mediaId: string }
  | {
      action: "forward_media";
      mediaId: string;
      mimeType: string;
      filename: string | null;
      caption: string;
      /**
       * Audio for the Hermes (07/12/2026): transcribed HERE and sent as a .md
       * attachment (the Hermes reads text, not sound). Forwarded voice notes
       * and audio files sent as documents.
       */
      transcribe?: boolean;
    };

export interface UzzopsRouteInput {
  clientId: string;
  phone: string;
  type: MessageType;
  content?: string;
  interactiveType?: "button_reply" | "list_reply";
  interactiveResponseId?: string;
  mediaId?: string;
  /** Media only: what Meta says the file is. */
  mimeType?: string;
  /** Document only (images come without a name). */
  filename?: string;
  /** Forwarded by the member (Meta context.forwarded). */
  forwarded?: boolean;
  env?: UzzopsBridgeEnv;
}

export const decideUzzopsRoute = (
  input: UzzopsRouteInput,
): UzzopsRouteDecision => {
  if (!isUzzopsMember(input)) return { action: "skip" };

  if (input.type === "text") {
    const message = (input.content ?? "").trim();
    return SALES_BOT_ESCAPE.test(message)
      ? { action: "sales_bot" }
      : { action: "forward_text", message };
  }

  if (input.type === "interactive" && input.interactiveResponseId) {
    return { action: "forward_button", buttonId: input.interactiveResponseId };
  }

  const mimeType = (input.mimeType ?? "").trim().toLowerCase();

  // The member's OWN voice note is a message to the Copiloto (as before).
  // A FORWARDED one (e.g. a client's audio) is material for the Hermes.
  if (input.type === "audio" && input.mediaId) {
    if (!input.forwarded) return { action: "forward_audio", mediaId: input.mediaId };
    return {
      action: "forward_media",
      mediaId: input.mediaId,
      mimeType: mimeType || "audio/ogg",
      filename: null,
      caption: "",
      transcribe: true,
    };
  }

  // Photo or document for the Hermes. UzzOPS decides whether to keep it.
  // An audio FILE sent as a document is transcribed like a forwarded voice note.
  if ((input.type === "image" || input.type === "document") && input.mediaId) {
    return {
      action: "forward_media",
      mediaId: input.mediaId,
      mimeType: mimeType || "application/octet-stream",
      filename: input.filename?.trim() || null,
      caption: (input.content ?? "").trim(),
      ...(input.type === "document" && mimeType.startsWith("audio/") ? { transcribe: true } : {}),
    };
  }

  if (input.type === "reaction") return { action: "ignore" };

  return { action: "unsupported_media" };
};

// ── Signed request ─────────────────────────────────────────────────────────
export interface UzzopsRequestPayload {
  from: string;
  message: string | null;
  button_id: string | null;
  message_id: string | null;
  kind: "text" | "audio_transcript";
}

export const signUzzopsRequest = (
  secret: string,
  timestamp: string,
  rawBody: string,
): string =>
  createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");

export type UzzopsReply =
  | { type: "text"; text: string }
  | { type: "interactive"; text: string; buttons: ReplyButtonsParams["buttons"] }
  | { type: "noop" };

const isButton = (value: unknown): value is { id: string; title: string } =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { id?: unknown }).id === "string" &&
  typeof (value as { title?: unknown }).title === "string";

export const parseUzzopsReply = (data: unknown): UzzopsReply | null => {
  if (typeof data !== "object" || data === null) return null;
  const { type, text, buttons } = data as {
    type?: unknown;
    text?: unknown;
    buttons?: unknown;
  };

  if (type === "noop") return { type: "noop" };
  if (typeof text !== "string" || text.trim().length === 0) return null;
  if (type === "text") return { type: "text", text };

  if (
    type === "interactive" &&
    Array.isArray(buttons) &&
    buttons.length > 0 &&
    buttons.length <= 3 &&
    buttons.every(isButton)
  ) {
    return {
      type: "interactive",
      text,
      buttons: buttons.map(({ id, title }) => ({ id, title })),
    };
  }
  return null;
};

export type UzzopsCallResult =
  | { outcome: "reply"; reply: UzzopsReply }
  | { outcome: "config_error"; status: number; detail?: string }
  | {
      outcome: "unavailable";
      reason: "timeout" | "network" | "http_error" | "invalid_reply";
      status?: number;
    };

// Contract: these mean "integration off / bad signature / bad request".
const CONFIG_ERROR_STATUSES = new Set([400, 401, 404]);

// UzzOPS answers config errors with { error: "<reason>" }: "assinatura inválida",
// "assinatura vencida", "integração desligada", "pedido inválido". Short, no
// personal data — safe to log, and it tells which side to fix.
const readErrorDetail = async (res: Response): Promise<string | undefined> => {
  const data = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return typeof data?.error === "string" ? data.error.slice(0, 80) : undefined;
};

/** {UZZOPS_AGENT_URL}/anexo, {UZZOPS_AGENT_URL}/anexo/concluir (same base, no new env). */
export const uzzopsSubUrl = (env: UzzopsBridgeEnv, suffix: string): string =>
  `${(env.url ?? "").trim().replace(/\/+$/, "")}${suffix}`;

type SignedPostResult =
  | { outcome: "ok"; status: number; data: unknown }
  | { outcome: "config_error"; status: number; detail?: string }
  | {
      outcome: "unavailable";
      reason: "timeout" | "network" | "http_error";
      status?: number;
    };

export const callUzzops = async (params: {
  payload: UzzopsRequestPayload;
  env: UzzopsBridgeEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}): Promise<UzzopsCallResult> => {
  const call = await postSignedJson({ ...params, url: params.env.url ?? "", body: params.payload });
  if (call.outcome !== "ok") return call;
  const reply = parseUzzopsReply(call.data);
  return reply
    ? { outcome: "reply", reply }
    : { outcome: "unavailable", reason: "invalid_reply", status: call.status };
};

/** Signed POST to any UzzOPS agent route (same HMAC contract). Never throws. */
const postSignedJson = async (params: {
  url: string;
  body: unknown;
  env: UzzopsBridgeEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}): Promise<SignedPostResult> => {
  const fetchImpl = params.fetchImpl ?? fetch;
  const timestamp = String((params.now ?? Date.now)());
  const rawBody = JSON.stringify(params.body);
  // Trim like UzzOPS does: a space or newline pasted into the Vercel value
  // would otherwise make every signature differ (seen on 23/11/2026).
  const signature = signUzzopsRequest(
    (params.env.secret ?? "").trim(),
    timestamp,
    rawBody,
  );

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    params.timeoutMs ?? UZZOPS_TIMEOUT_MS,
  );

  try {
    const res = await fetchImpl(params.url.trim(), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-uzzapp-ts": timestamp,
        "x-uzzapp-signature": signature,
      },
      body: rawBody,
      signal: controller.signal,
    });

    if (CONFIG_ERROR_STATUSES.has(res.status)) {
      return {
        outcome: "config_error",
        status: res.status,
        detail: await readErrorDetail(res),
      };
    }
    if (!res.ok) {
      return { outcome: "unavailable", reason: "http_error", status: res.status };
    }

    return { outcome: "ok", status: res.status, data: await res.json().catch(() => null) };
  } catch {
    return {
      outcome: "unavailable",
      reason: controller.signal.aborted ? "timeout" : "network",
    };
  } finally {
    clearTimeout(timer);
  }
};

// ── Delivery ───────────────────────────────────────────────────────────────
export interface UzzopsSenders {
  sendText: (
    phone: string,
    text: string,
    config: ClientConfig,
  ) => Promise<{ messageId: string }>;
  sendButtons: (
    phone: string,
    params: ReplyButtonsParams,
    config: ClientConfig,
  ) => Promise<{ messageId: string }>;
}

const defaultSenders = async (): Promise<UzzopsSenders> => {
  const { sendTextMessage } = await import("./meta");
  const { sendInteractiveButtons } = await import(
    "./whatsapp/interactiveMessages"
  );
  return { sendText: sendTextMessage, sendButtons: sendInteractiveButtons };
};

/** Downloads the voice note and runs Whisper with the UzzAI client's own key. */
export type AudioTranscriber = (params: {
  mediaId: string;
  phone: string;
  config: ClientConfig;
}) => Promise<string>;

const defaultTranscriber: AudioTranscriber = async ({ mediaId, phone, config }) => {
  const { downloadMetaMedia } = await import("@/nodes/downloadMetaMedia");
  const { transcribeAudio } = await import("@/nodes/transcribeAudio");
  const audio = await downloadMetaMedia(mediaId, config.apiKeys.metaAccessToken);
  const result = await transcribeAudio(
    audio,
    config.apiKeys.openaiApiKey,
    config.id,
    phone,
  );
  try {
    const { logWhisperUsage } = await import("./usageTracking");
    await logWhisperUsage(
      config.id,
      undefined,
      phone,
      result.durationSeconds || 0,
      result.usage.total_tokens,
    );
  } catch {
    // usage tracking is best-effort
  }
  return result.text;
};

/** Downloads an image/document from Meta with the UzzAI client's own token. */
export type MediaDownloader = (params: {
  mediaId: string;
  config: ClientConfig;
}) => Promise<Buffer>;

const defaultMediaDownloader: MediaDownloader = async ({ mediaId, config }) => {
  const { downloadMetaMedia } = await import("@/nodes/downloadMetaMedia");
  return downloadMetaMedia(mediaId, config.apiKeys.metaAccessToken);
};

// UzzOPS keeps up to 50 MB per file; bigger ones are refused there with a
// message, so we still ask (it answers) but never upload past this.
export const UZZOPS_MAX_MEDIA_BYTES = 50 * 1024 * 1024;

// Whisper takes up to 25 MB per file.
export const UZZOPS_MAX_AUDIO_BYTES = 25 * 1024 * 1024;
export const UZZOPS_AUDIO_TOO_BIG_TEXT =
  "Esse áudio tem mais de 25 MB e não consigo transcrever. Mande em partes menores.";

/** Transcribes an audio FILE (forwarded voice note or audio document) for the Hermes. */
export type AudioFileTranscriber = (params: {
  bytes: Buffer;
  mimeType: string;
  filename: string;
  phone: string;
  config: ClientConfig;
}) => Promise<string>;

const defaultAudioFileTranscriber: AudioFileTranscriber = async ({ bytes, mimeType, filename, phone, config }) => {
  const { transcribeAudio } = await import("./openai");
  const result = await transcribeAudio(bytes, config.apiKeys.openaiApiKey, config.id, phone, undefined, {
    name: filename,
    type: mimeType.split(";")[0].trim() || "audio/ogg",
  });
  try {
    const { logWhisperUsage } = await import("./usageTracking");
    await logWhisperUsage(config.id, undefined, phone, result.durationSeconds || 0, result.usage.total_tokens);
  } catch {
    // usage tracking is best-effort
  }
  return result.text;
};

const AUDIO_EXTENSIONS: Record<string, string> = {
  "audio/ogg": ".ogg",
  "audio/opus": ".ogg",
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/mp4": ".m4a",
  "audio/m4a": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/aac": ".aac",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/webm": ".webm",
  "audio/amr": ".amr",
};

/** Name Whisper needs (extension = format) and the .md name the Hermes sees. */
export const audioNames = (
  mimeType: string,
  filename: string | null,
  now: Date = new Date(),
): { whisperName: string; mdName: string } => {
  const base = mimeType.split(";")[0].trim().toLowerCase();
  const ext = AUDIO_EXTENSIONS[base] ?? ".ogg";
  if (filename) {
    const semExt = filename.replace(/\.[a-z0-9]{1,5}$/i, "");
    const temExt = /\.[a-z0-9]{1,5}$/i.test(filename);
    return { whisperName: temExt ? filename : `${filename}${ext}`, mdName: `${semExt}-transcricao.md` };
  }
  const hora = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  })
    .format(now)
    .replace(/:/g, "");
  return { whisperName: `audio${ext}`, mdName: `transcricao-audio-${hora}.md` };
};

/** The .md the Hermes reads: what it is, that it is automatic, then the text. */
export const transcriptMarkdown = (p: {
  text: string;
  filename: string | null;
  now?: Date;
}): string => {
  const quando = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    dateStyle: "short",
    timeStyle: "short",
  }).format(p.now ?? new Date());
  return [
    "# Transcrição de áudio (automática)",
    "",
    `- Recebido pelo WhatsApp em ${quando}${p.filename ? `, arquivo: ${p.filename}` : " (áudio encaminhado)"}.`,
    "- Transcrição automática (Whisper): nomes, números e termos técnicos podem ter erro. Na dúvida, diga que é preciso confirmar.",
    "",
    "---",
    "",
    p.text.trim(),
    "",
  ].join("\n");
};

export type UzzopsRouteOutcome =
  | "replied"
  | "noop"
  | "ignored"
  | "unsupported_media"
  | "config_error"
  | "unavailable"
  | "audio_failed"
  | "media_failed"
  | "send_failed";

export interface RouteUzzopsResult {
  ok: boolean;
  outcome: UzzopsRouteOutcome;
  replyType?: UzzopsReply["type"];
  status?: number;
  /** UzzOPS's own reason on 400/401/404, e.g. "assinatura inválida". */
  detail?: string;
}

/** One-line reason for the execution log, e.g. "uzzops_config_error 401: assinatura inválida". */
export const describeUzzopsFailure = (result: RouteUzzopsResult): string =>
  [
    `uzzops_${result.outcome}`,
    result.status ? ` ${result.status}` : "",
    result.detail ? `: ${result.detail}` : "",
  ].join("");

type ForwardDecision = Exclude<
  UzzopsRouteDecision,
  { action: "skip" } | { action: "sales_bot" }
>;

/**
 * Handles a member message end to end: transcribe (audio), call UzzOPS,
 * deliver the reply or the right fallback. Never throws. Logs carry no phone,
 * message body or secret — only outcome, status and reason.
 */
export const routeMessageToUzzops = async (params: {
  decision: ForwardDecision;
  phone: string;
  messageId?: string;
  config: ClientConfig;
  env?: UzzopsBridgeEnv;
  senders?: UzzopsSenders;
  transcribe?: AudioTranscriber;
  download?: MediaDownloader;
  transcribeFile?: AudioFileTranscriber;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<RouteUzzopsResult> => {
  const { decision, phone, config } = params;
  const env = params.env ?? readUzzopsBridgeEnv();

  if (decision.action === "ignore") return { ok: true, outcome: "ignored" };

  const senders = params.senders ?? (await defaultSenders());
  const sendFallback = async (text: string): Promise<void> => {
    try {
      await senders.sendText(phone, text, config);
    } catch {
      errorSafe("fallback message not delivered", undefined, LOG_CONTEXT);
    }
  };

  if (decision.action === "unsupported_media") {
    await sendFallback(UZZOPS_UNSUPPORTED_MEDIA_TEXT);
    return { ok: true, outcome: "unsupported_media" };
  }

  if (decision.action === "forward_media") {
    return forwardMediaToUzzops({
      decision,
      phone,
      messageId: params.messageId,
      config,
      env,
      senders,
      sendFallback,
      download: params.download ?? defaultMediaDownloader,
      transcribeFile: params.transcribeFile ?? defaultAudioFileTranscriber,
      fetchImpl: params.fetchImpl,
      timeoutMs: params.timeoutMs,
    });
  }

  const transcript =
    decision.action === "forward_audio"
      ? await (params.transcribe ?? defaultTranscriber)({
          mediaId: decision.mediaId,
          phone,
          config,
        }).catch(() => null)
      : undefined;

  if (transcript === null || transcript?.trim() === "") {
    errorSafe("audio transcription failed", undefined, LOG_CONTEXT);
    await sendFallback(UZZOPS_AUDIO_FAILED_TEXT);
    return { ok: false, outcome: "audio_failed" };
  }

  const payload: UzzopsRequestPayload = {
    from: digitsOnly(phone),
    message:
      decision.action === "forward_text"
        ? decision.message
        : (transcript ?? null),
    button_id: decision.action === "forward_button" ? decision.buttonId : null,
    message_id: params.messageId ?? null,
    kind: decision.action === "forward_audio" ? "audio_transcript" : "text",
  };

  const call = await callUzzops({
    payload,
    env,
    fetchImpl: params.fetchImpl,
    timeoutMs: params.timeoutMs,
  });

  if (call.outcome === "config_error") {
    errorSafe(
      "UzzOPS refused the request (integration off, bad signature or bad request)",
      { status: call.status, detail: call.detail },
      LOG_CONTEXT,
    );
    return {
      ok: false,
      outcome: "config_error",
      status: call.status,
      detail: call.detail,
    };
  }

  if (call.outcome === "unavailable") {
    errorSafe(
      "UzzOPS unavailable",
      { reason: call.reason, status: call.status },
      LOG_CONTEXT,
    );
    await sendFallback(UZZOPS_UNAVAILABLE_TEXT);
    return { ok: false, outcome: "unavailable", status: call.status };
  }

  return deliverReply(call.reply, phone, config, senders);
};

const deliverReply = async (
  reply: UzzopsReply,
  phone: string,
  config: ClientConfig,
  senders: UzzopsSenders,
): Promise<RouteUzzopsResult> => {
  if (reply.type === "noop") return { ok: true, outcome: "noop", replyType: "noop" };

  try {
    if (reply.type === "interactive") {
      await senders.sendButtons(
        phone,
        { body: reply.text, buttons: reply.buttons },
        config,
      );
    } else {
      await senders.sendText(phone, reply.text, config);
    }
    return { ok: true, outcome: "replied", replyType: reply.type };
  } catch {
    errorSafe("reply not delivered", { replyType: reply.type }, LOG_CONTEXT);
    return { ok: false, outcome: "send_failed", replyType: reply.type };
  }
};

/**
 * Image/document → UzzOPS bucket (contract R01, see the header): download
 * from Meta, ask UzzOPS for a signed upload URL, PUT the bytes there, confirm.
 * Never throws; no phone, file name or body in the logs.
 */
const forwardMediaToUzzops = async (p: {
  decision: Extract<UzzopsRouteDecision, { action: "forward_media" }>;
  phone: string;
  messageId?: string;
  config: ClientConfig;
  env: UzzopsBridgeEnv;
  senders: UzzopsSenders;
  sendFallback: (text: string) => Promise<void>;
  download: MediaDownloader;
  transcribeFile: AudioFileTranscriber;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<RouteUzzopsResult> => {
  const { decision, phone, config, env, senders, sendFallback } = p;
  const fetchImpl = p.fetchImpl ?? fetch;
  const from = digitsOnly(phone);
  const messageId = p.messageId ?? `sem-id-${Date.now()}`;

  const failed = async (what: string): Promise<RouteUzzopsResult> => {
    errorSafe(what, undefined, LOG_CONTEXT);
    await sendFallback(UZZOPS_MEDIA_FAILED_TEXT);
    return { ok: false, outcome: "media_failed" };
  };
  const notReached = async (
    call: Exclude<SignedPostResult, { outcome: "ok" }>,
  ): Promise<RouteUzzopsResult> => {
    if (call.outcome === "config_error") {
      errorSafe(
        "UzzOPS refused the file request (integration off, bad signature or bad request)",
        { status: call.status, detail: call.detail },
        LOG_CONTEXT,
      );
      return { ok: false, outcome: "config_error", status: call.status, detail: call.detail };
    }
    errorSafe("UzzOPS unavailable (file)", { reason: call.reason, status: call.status }, LOG_CONTEXT);
    await sendFallback(UZZOPS_UNAVAILABLE_TEXT);
    return { ok: false, outcome: "unavailable", status: call.status };
  };

  let bytes: Buffer;
  try {
    bytes = await p.download({ mediaId: decision.mediaId, config });
  } catch {
    return failed("media download failed");
  }

  // Audio: the Hermes gets the TRANSCRIPT as a .md (it reads text, not sound).
  let nome = decision.filename;
  let mime = decision.mimeType;
  if (decision.transcribe) {
    if (bytes.length > UZZOPS_MAX_AUDIO_BYTES) {
      await sendFallback(UZZOPS_AUDIO_TOO_BIG_TEXT);
      return { ok: false, outcome: "media_failed" };
    }
    const names = audioNames(decision.mimeType, decision.filename);
    let text: string;
    try {
      text = await p.transcribeFile({ bytes, mimeType: decision.mimeType, filename: names.whisperName, phone, config });
    } catch {
      errorSafe("audio file transcription failed", undefined, LOG_CONTEXT);
      await sendFallback(UZZOPS_AUDIO_FAILED_TEXT);
      return { ok: false, outcome: "audio_failed" };
    }
    if (!text.trim()) {
      await sendFallback(UZZOPS_AUDIO_FAILED_TEXT);
      return { ok: false, outcome: "audio_failed" };
    }
    bytes = Buffer.from(transcriptMarkdown({ text, filename: decision.filename }), "utf8");
    nome = names.mdName;
    mime = "text/markdown";
  }

  // 1. Ask where to put it (UzzOPS may answer with a refusal message instead).
  const ask = await postSignedJson({
    url: uzzopsSubUrl(env, "/anexo"),
    body: { from, message_id: messageId, nome, mime, tamanho: bytes.length },
    env,
    fetchImpl,
    timeoutMs: p.timeoutMs,
  });
  if (ask.outcome !== "ok") return notReached(ask);

  const upload = ask.data as { type?: unknown; anexo_id?: unknown; upload_url?: unknown } | null;
  if (upload?.type !== "upload") {
    const reply = parseUzzopsReply(ask.data);
    if (!reply) return notReached({ outcome: "unavailable", reason: "http_error", status: ask.status });
    return deliverReply(reply, phone, config, senders);
  }
  if (
    typeof upload.anexo_id !== "string" ||
    typeof upload.upload_url !== "string" ||
    !upload.upload_url.startsWith("https://") ||
    bytes.length > UZZOPS_MAX_MEDIA_BYTES
  ) {
    return failed("invalid upload answer from UzzOPS");
  }

  // 2. Bytes straight to the bucket (signed URL).
  try {
    const put = await fetchImpl(upload.upload_url, {
      method: "PUT",
      headers: { "content-type": mime },
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(p.timeoutMs ?? UZZOPS_TIMEOUT_MS),
    });
    if (!put.ok) return failed(`media upload refused (${put.status})`);
  } catch {
    return failed("media upload failed");
  }

  // 3. Confirm; the caption (if any) is answered there as a normal message.
  const done = await postSignedJson({
    url: uzzopsSubUrl(env, "/anexo/concluir"),
    body: { from, message_id: messageId, anexo_id: upload.anexo_id, legenda: decision.caption || null },
    env,
    fetchImpl,
    timeoutMs: p.timeoutMs,
  });
  if (done.outcome !== "ok") return notReached(done);
  const reply = parseUzzopsReply(done.data);
  if (!reply) return notReached({ outcome: "unavailable", reason: "http_error", status: done.status });
  return deliverReply(reply, phone, config, senders);
};
