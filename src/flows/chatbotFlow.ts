import {
  isFinanceiroOwner,
  isFinanceiroScopedClient,
  resolveCanonicalOwnerPhone,
  routeMessageToFinanceiro,
} from "@/lib/financeiro-bridge";
import {
  decideUzzopsRoute,
  describeUzzopsFailure,
  routeMessageToUzzops,
} from "@/lib/uzzops-bridge";
import { resolvePolicy } from "@/lib/policy-engine";
import {
  AIResponse,
  ClientConfig,
  StoredMediaMetadata,
  WhatsAppWebhookPayload,
} from "@/lib/types";
import { analyzeDocument } from "@/nodes/analyzeDocument";
import { analyzeImage } from "@/nodes/analyzeImage";
import { batchMessages } from "@/nodes/batchMessages";
import { checkHumanHandoffStatus } from "@/nodes/checkHumanHandoffStatus";
import { checkOrCreateCustomer } from "@/nodes/checkOrCreateCustomer";
import { downloadMetaMedia } from "@/nodes/downloadMetaMedia";
import { filterStatusUpdates } from "@/nodes/filterStatusUpdates";
import { formatResponse } from "@/nodes/formatResponse";
import { generateAIResponse } from "@/nodes/generateAIResponse";
import { getChatHistory } from "@/nodes/getChatHistory";
import { getRAGContextWithTrace } from "@/nodes/getRAGContext";
import { handleHumanHandoff } from "@/nodes/handleHumanHandoff";
import { normalizeMessage } from "@/nodes/normalizeMessage";
import { parseMessage } from "@/nodes/parseMessage";
import { pushToRedis } from "@/nodes/pushToRedis";
import { ErrorDetails, saveChatMessage } from "@/nodes/saveChatMessage";
import { transcribeAudio } from "@/nodes/transcribeAudio";
import { updateContactMetadata } from "@/nodes/updateContactMetadata";
// 🔧 Phase 1-3: Configuration-driven nodes
import { checkContinuity } from "@/nodes/checkContinuity";
import { classifyIntent } from "@/nodes/classifyIntent";
import { detectRepetition } from "@/nodes/detectRepetition";
// 🔄 Phase 4: Interactive Flows
import { checkInteractiveFlow } from "@/nodes/checkInteractiveFlow";
// 🎯 CRM Automation: Lead source capture and status updates
import { getAllowedToolNames } from "@/lib/agent-tools";
import { emitCrmAutomationEvent } from "@/lib/crm-automation-engine";
import { classifyCRMIntent } from "@/lib/crm-intent-classifier";
import { createExecutionLogger } from "@/lib/logger";
import { query } from "@/lib/postgres";
import { setWithExpiry } from "@/lib/redis";
import { createServiceRoleClient } from "@/lib/supabase";
import { dedupeToolCalls } from "@/lib/tool-call-dedup";
import {
  logGroqUsage,
  logOpenAIUsage,
  logWhisperUsage,
} from "@/lib/usageTracking";
import { captureLeadSource } from "@/nodes/captureLeadSource";
import {
  ensureCRMCard,
  updateCRMCardStatus,
} from "@/nodes/updateCRMCardStatus";
// 🔄 Flow synchronization - Option 4 (Hybrid)
import { getAllNodeStates, shouldExecuteNode } from "@/lib/flowHelpers";
// 📎 Media storage for displaying real files in conversations
import { uploadFileToStorage } from "@/lib/storage";
// 📊 Observability: trace logger (Sprint 1)
import { enqueueEvaluation } from "@/lib/evaluation-worker";
import {
  classifySupportCase,
  isLikelySupportMessage,
  upsertSupportCase,
} from "@/lib/support-cases";
import { createTraceLogger, MessageTraceLogger } from "@/lib/trace-logger";

export interface ChatbotFlowResult {
  success: boolean;
  messagesSent?: number;
  handedOff?: boolean;
  sentAsAudio?: boolean;
  skipped?: boolean;
  reason?: string;
  error?: string;
}

// 📎 MIME type to file extension mapping
const MIME_TO_EXTENSION: Record<string, string> = {
  // Audio
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/wav": "wav",
  "audio/webm": "webm",
  // Images
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  // Documents
  "application/pdf": "pdf",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "text/plain": "txt",
};

// Valid file extensions (for validation)
const VALID_EXTENSIONS = new Set([
  "ogg",
  "opus",
  "mp3",
  "m4a",
  "wav",
  "webm",
  "jpg",
  "jpeg",
  "png",
  "gif",
  "webp",
  "svg",
  "pdf",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "txt",
  "mp4",
  "avi",
  "mov",
]);

const estimateTraceCostUsd = (aiResponse: AIResponse): number => {
  const promptTokens = aiResponse.usage?.prompt_tokens ?? 0;
  const completionTokens = aiResponse.usage?.completion_tokens ?? 0;
  const provider = aiResponse.provider ?? "openai";

  if (provider === "groq") {
    return 0;
  }

  if (provider === "anthropic") {
    return (
      (promptTokens / 1_000_000) * 3.0 + (completionTokens / 1_000_000) * 15.0
    );
  }

  if (provider === "openai") {
    return (
      (promptTokens / 1_000_000) * 2.5 + (completionTokens / 1_000_000) * 10.0
    );
  }

  return 0;
};

const getExtensionFromMimeType = (
  mimeType: string,
  defaultExt: string = "bin",
): string => {
  // First try exact match from mapping
  if (MIME_TO_EXTENSION[mimeType]) {
    return MIME_TO_EXTENSION[mimeType];
  }
  // Try to extract from MIME type (e.g., 'image/jpeg' -> 'jpeg')
  const parts = mimeType.split("/");
  if (parts.length === 2) {
    // Handle cases like 'image/svg+xml' -> 'svg'
    const subtype = parts[1].split("+")[0].split(";")[0].toLowerCase();
    // Only use extracted extension if it's a known valid extension
    if (subtype && VALID_EXTENSIONS.has(subtype)) {
      return subtype;
    }
    // Special case: 'jpeg' should be 'jpg' for better compatibility
    if (subtype === "jpeg") {
      return "jpg";
    }
  }
  return defaultExt;
};

/**
 * 🔐 Processa mensagem do chatbot com configuração dinâmica do cliente
 *
 * @param payload - Payload do webhook do WhatsApp
 * @param config - Configuração do cliente (do Vault ou fallback)
 * @returns Resultado do processamento
 */
export const processChatbotMessage = async (
  payload: WhatsAppWebhookPayload,
  config: ClientConfig,
): Promise<ChatbotFlowResult> => {
  const logger = createExecutionLogger();

  const executionId = logger.startExecution(
    {
      source: "chatbotFlow",
      payload_from:
        payload.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.from,
    },
    config.id,
  ); // ⚡ Multi-tenant: passa client_id para isolamento de logs

  // 📊 Observability trace
  const rawPhone =
    payload.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.from ?? "";
  const rawMsg = payload.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
  const rawMessage =
    (rawMsg as { text?: { body?: string } })?.text?.body ?? rawMsg?.type ?? "";
  const whatsappMsgId =
    payload.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.id;

  const traceLogger: MessageTraceLogger = createTraceLogger({
    clientId: config.id,
    phone: rawPhone,
    userMessage: rawMessage,
    whatsappMessageId: whatsappMsgId,
  });
  traceLogger.markStage("webhook_received");
  let traceFlushed = false;
  let persistedTraceId: string | null = null;
  const flushTrace = async (): Promise<string | null> => {
    if (traceFlushed) return persistedTraceId;
    traceFlushed = true;
    try {
      persistedTraceId = await traceLogger.finish();
    } catch (flushError) {
      console.error("[chatbotFlow] Failed to flush trace:", flushError);
    }
    return persistedTraceId;
  };

  // 📋 Log config summary at flow start for Vercel debugging
  console.log(`[chatbotFlow] 🤖 Starting flow for client "${config.name}":`, {
    activeAgent: config.activeAgent
      ? `${config.activeAgent.name} (id: ${config.activeAgent.id.substring(
          0,
          8,
        )}...)`
      : "NONE",
    provider: config.primaryProvider,
    model:
      config.primaryProvider === "groq"
        ? config.models.groqModel
        : config.models.openaiModel,
    batchingDelaySeconds: config.settings.batchingDelaySeconds,
    messageDelayMs: config.settings.messageDelayMs,
    messageSplitEnabled: config.settings.messageSplitEnabled,
    temperature: config.settings.temperature,
    maxTokens: config.settings.maxTokens,
    promptFirstLine:
      config.prompts.systemPrompt?.split("\n")[0]?.substring(0, 120) ||
      "(empty)",
  });

  try {
    // 🔄 FLOW SYNC: Fetch all node enabled states for this client
    const nodeStates = await getAllNodeStates(config.id);

    // NODE 1: Filter Status Updates (always executes - not configurable)
    logger.logNodeStart("1. Filter Status Updates", payload);
    const filteredPayload = filterStatusUpdates(payload);
    if (!filteredPayload) {
      logger.logNodeSuccess("1. Filter Status Updates", {
        filtered: true,
        reason: "Status update",
      });
      logger.finishExecution("success");
      return { success: true };
    }
    logger.logNodeSuccess("1. Filter Status Updates", { filtered: false });

    // NODE 2: Parse Message
    logger.logNodeStart("2. Parse Message", filteredPayload);
    const parsedMessage = parseMessage(filteredPayload);
    traceLogger.markStage("normalized", {
      messageType: parsedMessage.type,
    });
    logger.logNodeSuccess("2. Parse Message", {
      phone: parsedMessage.phone,
      type: parsedMessage.type,
    });

    // NODE 2.1: Financeiro Bridge
    // Short-circuits the entire chatbot pipeline for messages from the owner's
    // personal phone(s). Forwards to the external financeiro agent
    // (gestao.luisfboff.com/api/agente/whatsapp) and sends back its reply —
    // either a plain text message or a 3-button approval card. Gated by the
    // FINANCEIRO_OWNER_NUMBERS env var; feature is off when unset.
    if (isFinanceiroOwner(parsedMessage.phone) && isFinanceiroScopedClient(config.id)) {
      logger.logNodeStart("2.1. Financeiro Bridge", {
        phone: parsedMessage.phone,
        type: parsedMessage.type,
      });

      const isButtonReply =
        parsedMessage.type === "interactive" &&
        parsedMessage.interactiveType === "button_reply" &&
        !!parsedMessage.interactiveResponseId;
      const isPlainText =
        parsedMessage.type === "text" &&
        !!parsedMessage.content &&
        parsedMessage.content.trim().length > 0;

      // We only forward text and button replies — media/audio/etc. are not
      // supported by the financeiro endpoint yet. Tell the user politely.
      if (!isButtonReply && !isPlainText) {
        try {
          const { sendTextMessage } = await import("@/lib/meta");
          await sendTextMessage(
            parsedMessage.phone,
            "Por enquanto o assistente financeiro só entende texto e respostas de botão. Tenta escrever sua mensagem.",
            config,
          );
        } catch (sendError) {
          console.warn(
            "[chatbotFlow] financeiro-bridge: failed to send unsupported-media notice",
            sendError,
          );
        }
        logger.logNodeSuccess("2.1. Financeiro Bridge", {
          routed: true,
          reason: "unsupported_media_type",
          type: parsedMessage.type,
        });
        logger.finishExecution("success");
        await flushTrace();
        return {
          success: true,
          skipped: true,
          reason: "financeiro_unsupported_media",
        };
      }

      // Re-key the sender to the canonical owner phone so the financeiro
      // conversation stays unified across the source number (BR business) and
      // the FINANCEIRO_REPLY_TO alias (e.g. FR) — important so button taps
      // find their pending approvals.
      const canonicalPhone =
        resolveCanonicalOwnerPhone(parsedMessage.phone) ?? parsedMessage.phone;
      const routeResult = await routeMessageToFinanceiro({
        phone: canonicalPhone,
        text: isPlainText ? parsedMessage.content : undefined,
        buttonId: isButtonReply
          ? parsedMessage.interactiveResponseId
          : undefined,
        config,
      });

      if (routeResult.ok) {
        logger.logNodeSuccess("2.1. Financeiro Bridge", {
          routed: true,
          replyType: routeResult.replyType,
          messageId: routeResult.messageId,
        });
        logger.finishExecution("success");
        await flushTrace();
        return {
          success: true,
          skipped: true,
          reason: "financeiro_route",
        };
      } else {
        const failureReason = routeResult.reason;
        const failureError = routeResult.error;
        logger.logNodeError(
          "2.1. Financeiro Bridge",
          new Error(`${failureReason}: ${failureError ?? ""}`),
        );
        logger.finishExecution("error");
        await flushTrace();
        return {
          success: false,
          skipped: true,
          reason: "financeiro_route",
          error: failureReason,
        };
      }
    }

    // NODE 2.2: UzzOPS Bridge
    // UzzAI partners (UZZOPS_MEMBER_NUMBERS) writing to the UzzAI number
    // (UZZOPS_CLIENT_ID) talk to the UzzOPS Copiloto, not the sales bot.
    // Runs BEFORE business hours (2.5) so the Copiloto also answers at night.
    // "#bot ..." from a member falls through to the sales bot. Off when any
    // UZZOPS_* env is empty. No phone or message body in these logs.
    const uzzopsDecision = decideUzzopsRoute({
      clientId: config.id,
      phone: parsedMessage.phone,
      type: parsedMessage.type,
      content: parsedMessage.content,
      interactiveType: parsedMessage.interactiveType,
      interactiveResponseId: parsedMessage.interactiveResponseId,
      mediaId: parsedMessage.metadata?.id,
      mimeType: parsedMessage.metadata?.mimeType,
      filename: parsedMessage.metadata?.filename,
      forwarded: parsedMessage.forwarded,
    });

    if (
      uzzopsDecision.action !== "skip" &&
      uzzopsDecision.action !== "sales_bot"
    ) {
      logger.logNodeStart("2.2. UzzOPS Bridge", {
        action: uzzopsDecision.action,
        type: parsedMessage.type,
      });

      const uzzopsResult = await routeMessageToUzzops({
        decision: uzzopsDecision,
        phone: parsedMessage.phone,
        messageId: parsedMessage.messageId,
        config,
      });

      if (uzzopsResult.ok) {
        logger.logNodeSuccess("2.2. UzzOPS Bridge", uzzopsResult);
      } else {
        logger.logNodeError(
          "2.2. UzzOPS Bridge",
          new Error(describeUzzopsFailure(uzzopsResult)),
        );
      }
      logger.finishExecution(uzzopsResult.ok ? "success" : "error");
      await flushTrace();
      return {
        success: uzzopsResult.ok,
        skipped: true,
        reason: "uzzops_bridge",
        ...(uzzopsResult.ok ? {} : { error: uzzopsResult.outcome }),
      };
    }

    // NODE 2.5: Business Hours Check
    if (config.businessHours?.enabled) {
      const { isWithinBusinessHours } = await import("@/lib/business-hours");
      const withinHours = isWithinBusinessHours(
        config.businessHours.schedule,
        config.businessHours.timezone,
      );

      if (!withinHours) {
        logger.logNodeStart("2.5. Business Hours Check", {
          timezone: config.businessHours.timezone,
          result: "outside_hours",
        });

        if (config.businessHours.offMessage) {
          const { sendTextMessage } = await import("@/lib/meta");
          await sendTextMessage(
            parsedMessage.phone,
            config.businessHours.offMessage,
            config,
          );
        }

        logger.logNodeSuccess("2.5. Business Hours Check", {
          action: config.businessHours.offMessage
            ? "sent_off_message"
            : "silent",
        });
        logger.finishExecution("success");
        return { success: true };
      }

      logger.logNodeSuccess("2.5. Business Hours Check", {
        result: "within_hours",
      });
    }

    // NODE 3: Check/Create Customer
    logger.logNodeStart("3. Check/Create Customer", {
      phone: parsedMessage.phone,
      name: parsedMessage.name,
    });
    const customer = await checkOrCreateCustomer({
      phone: parsedMessage.phone,
      name: parsedMessage.name,
      clientId: config.id, // 🔐 Multi-tenant: Associa customer ao cliente
    });
    logger.logNodeSuccess("3. Check/Create Customer", {
      status: customer.status,
    });

    // ✨ FASE 8: Fetch conversation ID early for unified tracking across all APIs
    const supabase = createServiceRoleClient() as any;
    const { data: conversation } = await supabase
      .from("conversations")
      .select("id")
      .eq("client_id", config.id)
      .eq("phone", parsedMessage.phone)
      .maybeSingle();

    // ═════════════════════════════════════════════════════════════════
    // 🎯 CRM INTEGRATION: Ensure card exists and capture lead source
    // ═════════════════════════════════════════════════════════════════
    let isFirstMessage = customer.status === "bot" && !conversation;
    try {
      const historyCount = await query<{ user_messages: number }>(
        `SELECT COUNT(*)::int AS user_messages
         FROM n8n_chat_histories
         WHERE client_id = $1
           AND session_id = $2
           AND message->>'type' = 'human'`,
        [config.id, parsedMessage.phone],
      );
      const priorUserMessages = historyCount.rows[0]?.user_messages ?? 0;
      isFirstMessage = priorUserMessages === 0;
    } catch (historyError) {
      console.warn(
        "[chatbotFlow] Failed to compute first-message from history, using fallback heuristic:",
        historyError,
      );
    }

    const crmConversationStatus = customer.status as
      | "bot"
      | "humano"
      | "transferido";
    let crmCardId: string | undefined;

    try {
      // Ensure CRM card exists (auto-create if enabled)
      const cardResult = await ensureCRMCard(
        config.id,
        parsedMessage.phone,
        parsedMessage.name,
      );

      console.log(
        `[chatbotFlow] 🎯 CRM ensureCRMCard result: ${
          cardResult
            ? `cardId=${cardResult.cardId} created=${cardResult.created}`
            : "null (auto_create_cards disabled or no column)"
        }`,
      );

      if (cardResult) {
        crmCardId = cardResult.cardId;

        // Capture lead source if message has referral (from Meta Ads)
        if (parsedMessage.referral || isFirstMessage) {
          const leadSourceResult = await captureLeadSource({
            clientId: config.id,
            cardId: crmCardId,
            phone: parsedMessage.phone,
            contactName: parsedMessage.name,
            referral: parsedMessage.referral,
            isFirstMessage,
          });

          if (
            leadSourceResult.captured &&
            leadSourceResult.automationsTriggered > 0
          ) {
            logger.logNodeSuccess("3.2. CRM Lead Source", {
              sourceType: leadSourceResult.sourceType,
              automationsTriggered: leadSourceResult.automationsTriggered,
            });
          }
        }

        // Update CRM card status for message received
        await updateCRMCardStatus({
          clientId: config.id,
          phone: parsedMessage.phone,
          event: "message_received",
          conversationStatus: crmConversationStatus,
          metadata: {
            messageDirection: "incoming",
            sentBy: "human",
            messageId: parsedMessage.messageId,
            isFirstMessage,
          },
        });
      }
    } catch (crmError) {
      // CRM integration is non-critical, continue processing
      console.warn("[chatbotFlow] CRM integration error:", crmError);
    }
    traceLogger.markStage("context_loaded", {
      customerStatus: customer.status,
      hasConversation: !!conversation,
      crmCardId: crmCardId ?? null,
    });

    // ═════════════════════════════════════════════════════════════════
    // 🚦 PHASE 4: STATUS-BASED ROUTING (CRITICAL - EXECUTES FIRST)
    // ═════════════════════════════════════════════════════════════════
    console.log(`📊 [chatbotFlow] Contact status: ${customer.status}`);

    // ROUTE 1: Flow Interativo Ativo (maximum priority)
    if (customer.status === "fluxo_inicial") {
      console.log(
        "🔄 [chatbotFlow] Contact in interactive flow - processing via FlowExecutor",
      );
      logger.logNodeStart("3.1. Route to Interactive Flow", {
        status: customer.status,
      });

      // ✅ User messages are saved by NODE 8 (line 596) with full metadata (wamid, mediaMetadata)
      // ✅ Interactive flow messages are saved by FlowExecutor.continueFlow()
      // ✅ This ensures single insert per message (no duplicates)

      // Check interactive flow
      const flowResult = await checkInteractiveFlow({
        clientId: config.id,
        phone: parsedMessage.phone,
        content: parsedMessage.content,
        isInteractiveReply: parsedMessage.type === "interactive",
        interactiveResponseId: parsedMessage.interactiveResponseId,
      });

      if (flowResult.flowExecuted) {
        logger.logNodeSuccess("3.1. Route to Interactive Flow", {
          flowExecuted: true,
          flowName: flowResult.flowName,
        });
        logger.finishExecution("success");
        return { success: true };
      }

      // If flow wasn't executed (edge case), update status to 'bot' and continue to AI
      console.warn(
        "⚠️ [chatbotFlow] Status is fluxo_inicial but flow was not executed - updating to bot",
      );

      // 🔧 FIX: Update status to 'bot' when no flow was executed
      const { error: statusUpdateError } = await supabase
        .from("clientes_whatsapp")
        .update({ status: "bot" })
        .eq("telefone", parsedMessage.phone)
        .eq("client_id", config.id);

      if (statusUpdateError) {
        console.error(
          `❌ [chatbotFlow] Failed to update status to bot: ${statusUpdateError.message}`,
        );
      } else {
        console.log(
          `✅ [chatbotFlow] Status changed: fluxo_inicial → bot (${parsedMessage.phone})`,
        );
        // Update local customer object for consistency in this execution
        customer.status = "bot";
      }

      logger.logNodeSuccess("3.1. Route to Interactive Flow", {
        flowExecuted: false,
        continuingToAI: true,
        statusUpdatedToBot: !statusUpdateError,
      });
    }

    // ROUTE 2: Atendimento Humano (human/transferred status)
    // Note: This is now handled by checkHumanHandoffStatus (NODE 6)
    // but we keep this comment for clarity about the routing logic
    // Status 'humano' or 'transferido' will be caught by NODE 6

    // ROUTE 2.5: No active agent — bot is paused, do not respond
    if (!config.activeAgent) {
      console.log(
        "⏸️ [chatbotFlow] No active agent configured — bot is paused, skipping AI response.",
      );

      // Still save the incoming message so it appears in the conversation view
      try {
        const rawContent =
          parsedMessage.type === "image"
            ? parsedMessage.content && parsedMessage.content.trim().length > 0
              ? `[Imagem recebida] ${parsedMessage.content}`
              : "[Imagem recebida]"
            : parsedMessage.type === "audio"
            ? "[Áudio recebido]"
            : parsedMessage.type === "document"
            ? "[Documento recebido]"
            : parsedMessage.type === "sticker"
            ? "[Figurinha recebida]"
            : parsedMessage.content || "";

        // Guarda o arquivo da mídia (só download + storage; sem IA e sem
        // enviar nada) para que o conteúdo não se perca com o bot pausado.
        // A transcrição dos áudios é feita fora daqui (app financeiro).
        let pausedMediaMetadata: StoredMediaMetadata | undefined;
        const mediaType = parsedMessage.type;
        if (
          (mediaType === "audio" ||
            mediaType === "image" ||
            mediaType === "document" ||
            mediaType === "sticker") &&
          parsedMessage.metadata?.id
        ) {
          try {
            const buffer = await downloadMetaMedia(
              parsedMessage.metadata.id,
              config.apiKeys.metaAccessToken,
            );
            const fallback =
              mediaType === "audio"
                ? { mime: "audio/ogg", ext: "ogg" }
                : mediaType === "document"
                ? { mime: "application/pdf", ext: "pdf" }
                : mediaType === "sticker"
                ? { mime: "image/webp", ext: "webp" }
                : { mime: "image/jpeg", ext: "jpg" };
            const mimeType = parsedMessage.metadata.mimeType || fallback.mime;
            const filename =
              (mediaType === "document" && parsedMessage.metadata.filename) ||
              `${mediaType}_${parsedMessage.phone}_${Date.now()}.${getExtensionFromMimeType(mimeType, fallback.ext)}`;
            const url = await uploadFileToStorage(
              buffer,
              filename,
              mimeType,
              config.id,
            );
            pausedMediaMetadata = {
              type: mediaType === "sticker" ? "image" : mediaType,
              url,
              mimeType,
              filename,
              size: buffer.length,
            };
          } catch (mediaError) {
            console.warn(
              "[chatbotFlow] Paused bot: media download/upload failed (saving placeholder only):",
              mediaError,
            );
          }
        }

        await saveChatMessage({
          phone: parsedMessage.phone,
          message: rawContent,
          type: "user",
          clientId: config.id,
          wamid: parsedMessage.messageId,
          mediaMetadata: pausedMediaMetadata,
        });
        console.log(
          "💾 [chatbotFlow] Incoming message saved (no active agent).",
        );
      } catch (saveError) {
        console.warn(
          "[chatbotFlow] Failed to save message while bot is paused:",
          saveError,
        );
      }

      logger.logNodeSuccess("0. Guard: No Active Agent", {
        reason: "no_active_agent",
        action: "silent_skip",
      });
      logger.finishExecution("success");
      await flushTrace();
      return { success: true, skipped: true };
    }

    // ROUTE 3: Bot/IA (status === 'bot' OR new contact)
    // Continue to normal pipeline below
    console.log("🤖 [chatbotFlow] Processing via bot/IA pipeline");

    // NODE 4: Process Media (audio/image/document) - configurable
    // 🔧 IMPORTANT: Process media BEFORE checking human handoff status
    // This ensures that when a conversation is with a human, the audio/image/PDF
    // transcription is still available for the human attendant to see
    let processedContent: string | undefined;
    // 📎 Track media metadata for displaying real files in conversation
    let mediaMetadata: StoredMediaMetadata | undefined;

    const shouldProcessMedia = shouldExecuteNode("process_media", nodeStates);

    if (
      shouldProcessMedia &&
      (parsedMessage.type === "audio" ||
        parsedMessage.type === "image" ||
        parsedMessage.type === "document" ||
        parsedMessage.type === "sticker") &&
      parsedMessage.metadata?.id
    ) {
      logger.logNodeStart("4. Process Media", { type: parsedMessage.type });

      if (parsedMessage.type === "audio" && parsedMessage.metadata?.id) {
        const audioBuffer = await downloadMetaMedia(
          parsedMessage.metadata.id,
          config.apiKeys.metaAccessToken,
        );
        logger.logNodeSuccess("4a. Download Audio", {
          size: audioBuffer.length,
        });

        // 📎 Upload audio to Supabase Storage
        try {
          const mimeType = parsedMessage.metadata.mimeType || "audio/ogg";
          const extension = getExtensionFromMimeType(mimeType, "ogg");
          const filename = `audio_${
            parsedMessage.phone
          }_${Date.now()}.${extension}`;
          const mediaUrl = await uploadFileToStorage(
            audioBuffer,
            filename,
            mimeType,
            config.id,
          );
          mediaMetadata = {
            type: "audio",
            url: mediaUrl,
            mimeType,
            filename,
            size: audioBuffer.length,
          };
          logger.logNodeSuccess("4a.1. Upload Audio to Storage", {
            url: mediaUrl,
          });
        } catch (uploadError) {
          // Failed to upload audio to storage - non-critical, continue processing
        }

        // ❌ FIX: Wrap transcription in try-catch to save error as failed message
        try {
          const transcriptionResult = await transcribeAudio(
            audioBuffer,
            config.apiKeys.openaiApiKey,
            config.id,
            parsedMessage.phone,
          );
          processedContent = transcriptionResult.text;
          logger.logNodeSuccess("4b. Transcribe Audio", {
            transcription: processedContent.substring(0, 100),
          });

          // 📊 Registrar uso de Whisper
          try {
            await logWhisperUsage(
              config.id,
              undefined,
              parsedMessage.phone,
              transcriptionResult.durationSeconds || 0,
              transcriptionResult.usage.total_tokens,
            );
          } catch (usageError) {
            // Failed to log Whisper usage - non-critical
          }
        } catch (transcriptionError) {
          // ❌ Save transcription error as failed USER message in conversation
          const errorMessage =
            transcriptionError instanceof Error
              ? transcriptionError.message
              : "Unknown transcription error";

          const transcriptionErrorDetails: ErrorDetails = {
            code: "TRANSCRIPTION_FAILED",
            title: "Falha na Transcrição",
            message: `Não foi possível transcrever o áudio: ${errorMessage}`,
          };

          await saveChatMessage({
            phone: parsedMessage.phone,
            message: "🎤 [Áudio não pôde ser transcrito]",
            type: "user",
            clientId: config.id,
            mediaMetadata,
            wamid: parsedMessage.messageId,
            status: "failed",
            errorDetails: transcriptionErrorDetails,
          });

          logger.logNodeError("4b. Transcribe Audio", transcriptionError);
          logger.finishExecution("error");
          return { success: false, error: errorMessage };
        }
      } else if (parsedMessage.type === "image" && parsedMessage.metadata?.id) {
        const imageBuffer = await downloadMetaMedia(
          parsedMessage.metadata.id,
          config.apiKeys.metaAccessToken,
        );
        logger.logNodeSuccess("4a. Download Image", {
          size: imageBuffer.length,
        });

        // 📎 Upload image to Supabase Storage
        try {
          const mimeType = parsedMessage.metadata.mimeType || "image/jpeg";
          const extension = getExtensionFromMimeType(mimeType, "jpg");
          const filename = `image_${
            parsedMessage.phone
          }_${Date.now()}.${extension}`;
          const mediaUrl = await uploadFileToStorage(
            imageBuffer,
            filename,
            mimeType,
            config.id,
          );
          mediaMetadata = {
            type: "image",
            url: mediaUrl,
            mimeType,
            filename,
            size: imageBuffer.length,
          };
          logger.logNodeSuccess("4a.1. Upload Image to Storage", {
            url: mediaUrl,
          });
        } catch (uploadError) {
          // Failed to upload image to storage - non-critical
        }

        // ❌ FIX: Wrap image analysis in try-catch to save error as failed message
        try {
          const visionResult = await analyzeImage(
            imageBuffer,
            parsedMessage.metadata.mimeType || "image/jpeg",
            config.apiKeys.openaiApiKey,
            config.id,
            parsedMessage.phone,
            conversation?.id, // ✨ FASE 8: Pass conversation ID
          );

          // Passar apenas a descrição da IA (a legenda será adicionada pelo normalizeMessage)
          processedContent = visionResult.text;

          logger.logNodeSuccess("4b. Analyze Image", {
            description: processedContent.substring(0, 100),
          });

          // 📊 Registrar uso de GPT-4o Vision
          try {
            await logOpenAIUsage(
              config.id,
              undefined,
              parsedMessage.phone,
              visionResult.model,
              visionResult.usage,
            );
          } catch (usageError) {
            // Failed to log Vision usage - non-critical
          }
        } catch (visionError) {
          // ❌ Save vision analysis error as failed USER message in conversation
          const errorMessage =
            visionError instanceof Error
              ? visionError.message
              : "Unknown vision error";

          const visionErrorDetails: ErrorDetails = {
            code: "VISION_FAILED",
            title: "Falha na Análise de Imagem",
            message: `Não foi possível analisar a imagem: ${errorMessage}`,
          };

          await saveChatMessage({
            phone: parsedMessage.phone,
            message: "🖼️ [Imagem não pôde ser analisada]",
            type: "user",
            clientId: config.id,
            mediaMetadata,
            wamid: parsedMessage.messageId,
            status: "failed",
            errorDetails: visionErrorDetails,
          });

          logger.logNodeError("4b. Analyze Image", visionError);
          logger.finishExecution("error");
          return { success: false, error: errorMessage };
        }
      } else if (
        parsedMessage.type === "document" &&
        parsedMessage.metadata?.id
      ) {
        const documentBuffer = await downloadMetaMedia(
          parsedMessage.metadata.id,
          config.apiKeys.metaAccessToken,
        );
        logger.logNodeSuccess("4a. Download Document", {
          size: documentBuffer.length,
          filename: parsedMessage.metadata.filename,
        });

        // 📎 Upload document to Supabase Storage
        try {
          const filename =
            parsedMessage.metadata.filename ||
            `document_${parsedMessage.phone}_${Date.now()}.pdf`;
          const mediaUrl = await uploadFileToStorage(
            documentBuffer,
            filename,
            parsedMessage.metadata.mimeType || "application/pdf",
            config.id,
          );
          mediaMetadata = {
            type: "document",
            url: mediaUrl,
            mimeType: parsedMessage.metadata.mimeType || "application/pdf",
            filename,
            size: documentBuffer.length,
          };
          logger.logNodeSuccess("4a.1. Upload Document to Storage", {
            url: mediaUrl,
          });
        } catch (uploadError) {
          // Failed to upload document to storage - non-critical
        }

        // ❌ FIX: Wrap document analysis in try-catch to save error as failed message
        try {
          const documentResult = await analyzeDocument(
            documentBuffer,
            parsedMessage.metadata.mimeType,
            parsedMessage.metadata.filename,
            config.apiKeys.openaiApiKey,
            config.id,
            parsedMessage.phone,
            conversation?.id, // ✨ FASE 8: Pass conversation ID
          );

          processedContent = documentResult.content;

          logger.logNodeSuccess("4b. Analyze Document", {
            summary: processedContent.substring(0, 100),
          });

          // 📊 Registrar uso de GPT-4o PDF (se houver usage data)
          if (documentResult.usage && documentResult.model) {
            try {
              await logOpenAIUsage(
                config.id,
                undefined,
                parsedMessage.phone,
                documentResult.model,
                documentResult.usage,
              );
            } catch (usageError) {
              // Failed to log PDF usage - non-critical
            }
          }
        } catch (documentError) {
          // ❌ Save document analysis error as failed USER message in conversation
          const errorMessage =
            documentError instanceof Error
              ? documentError.message
              : "Unknown document error";

          const documentErrorDetails: ErrorDetails = {
            code: "DOCUMENT_FAILED",
            title: "Falha na Análise de Documento",
            message: `Não foi possível analisar o documento: ${errorMessage}`,
          };

          await saveChatMessage({
            phone: parsedMessage.phone,
            message: `📄 [Documento não pôde ser analisado: ${
              parsedMessage.metadata.filename || "documento"
            }]`,
            type: "user",
            clientId: config.id,
            mediaMetadata,
            wamid: parsedMessage.messageId,
            status: "failed",
            errorDetails: documentErrorDetails,
          });

          logger.logNodeError("4b. Analyze Document", documentError);
          logger.finishExecution("error");
          return { success: false, error: errorMessage };
        }
      } else if (
        parsedMessage.type === "sticker" &&
        parsedMessage.metadata?.id
      ) {
        // 🎨 Download and store sticker (no AI analysis needed)
        const stickerBuffer = await downloadMetaMedia(
          parsedMessage.metadata.id,
          config.apiKeys.metaAccessToken,
        );
        logger.logNodeSuccess("4a. Download Sticker", {
          size: stickerBuffer.length,
        });

        // 📎 Upload sticker to Supabase Storage
        try {
          const mimeType = parsedMessage.metadata.mimeType || "image/webp";
          const extension = getExtensionFromMimeType(mimeType, "webp");
          const filename = `sticker_${
            parsedMessage.phone
          }_${Date.now()}.${extension}`;
          const stickerUrl = await uploadFileToStorage(
            stickerBuffer,
            filename,
            mimeType,
            config.id,
          );
          mediaMetadata = {
            type: "sticker",
            url: stickerUrl,
            mimeType,
            filename,
            size: stickerBuffer.length,
          };
          logger.logNodeSuccess("4a.1. Upload Sticker to Storage", {
            url: stickerUrl,
          });
        } catch (uploadError) {
          // Failed to upload sticker to storage - non-critical
          logger.logNodeError("4a.1. Upload Sticker", uploadError);
        }

        // 🎨 Stickers don't need AI analysis - just save and continue
        processedContent = "[Sticker]";
        logger.logNodeSuccess("4b. Sticker Processed", { type: "sticker" });
      }
    } else if (!shouldProcessMedia) {
      logger.logNodeSuccess("4. Process Media", {
        skipped: true,
        reason: "node disabled",
      });
    } else {
      logger.logNodeSuccess("4. Process Media", {
        skipped: true,
        reason: "text message",
      });
    }

    // NODE 5: Normalize Message
    logger.logNodeStart("5. Normalize Message", {
      parsedMessage,
      processedContent,
    });
    const normalizedMessage = normalizeMessage({
      parsedMessage,
      processedContent,
    });
    logger.logNodeSuccess("5. Normalize Message", {
      content: normalizedMessage.content,
    });

    // Node 5.1: Emit keyword_detected (deterministic, condition matching ocorre no engine)
    if (crmCardId && normalizedMessage.content?.trim()) {
      try {
        await emitCrmAutomationEvent({
          clientId: config.id,
          cardId: crmCardId,
          triggerType: "keyword_detected",
          dedupeKey: `keyword_detected:${crmCardId}:${
            parsedMessage.messageId || normalizedMessage.content.slice(0, 80)
          }`,
          triggerData: {
            message_text: normalizedMessage.content,
            message_text_lower: normalizedMessage.content.toLowerCase(),
            message_type: parsedMessage.type,
            is_first_message: isFirstMessage,
            contact_name: parsedMessage.name ?? null,
          },
        });
      } catch (automationError) {
        console.warn(
          "[chatbotFlow] keyword_detected emit failed:",
          automationError,
        );
      }
    }

    // NODE 6: Check Human Handoff Status
    // 🔧 Moved AFTER media processing so that human attendants can see
    // audio transcriptions, image descriptions, and PDF summaries
    logger.logNodeStart("6. Check Human Handoff Status", {
      phone: parsedMessage.phone,
    });
    const handoffCheck = await checkHumanHandoffStatus({
      phone: parsedMessage.phone,
      clientId: config.id,
    });
    logger.logNodeSuccess("6. Check Human Handoff Status", handoffCheck);

    // Se está em atendimento humano, salva mensagem (com transcrição) e para o bot
    if (handoffCheck.skipBot) {
      // NODE 6.1: Bot Processing Skipped (but message is saved WITH transcription)
      logger.logNodeSuccess("6.1. Bot Processing Skipped", {
        reason: handoffCheck.reason,
        status: handoffCheck.customerStatus,
        messageWillBeSaved: !handoffCheck.skipSave,
        messageHasTranscription: !!processedContent,
        botWillNotRespond: true,
        silenced: !!handoffCheck.skipSave,
      });

      if (!handoffCheck.skipSave) {
        // Para imagens, salvar uma versão simplificada no histórico
        let messageForHistory = normalizedMessage.content;
        if (parsedMessage.type === "image") {
          messageForHistory =
            parsedMessage.content && parsedMessage.content.trim().length > 0
              ? `[Imagem recebida] ${parsedMessage.content}`
              : "[Imagem recebida]";
        }

        // Salvar mensagem do usuário no histórico (agora COM transcrição/descrição)
        // 📎 Include media metadata for displaying real files in conversation
        // 📱 Include wamid for WhatsApp message reactions
        await saveChatMessage({
          phone: parsedMessage.phone,
          message: messageForHistory,
          type: "user",
          clientId: config.id,
          mediaMetadata,
          wamid: parsedMessage.messageId, // Store WhatsApp message ID for reactions
        });
      }

      logger.finishExecution("success");
      return {
        success: true,
      };
    }

    // NODE 6.5: Check Duplicate Message EARLY (before Redis push)
    // ⚠️ CRITICAL: Prevent duplicate webhook deliveries from polluting Redis batch buffer.
    logger.logNodeStart("6.5. Check Duplicate Message (Early)", {
      phone: parsedMessage.phone,
      contentLength: normalizedMessage.content.length,
    });

    const { checkDuplicateMessage } = await import(
      "@/nodes/checkDuplicateMessage"
    );
    const duplicateCheck = await checkDuplicateMessage({
      phone: parsedMessage.phone,
      messageContent: normalizedMessage.content,
      clientId: config.id,
      wamid: parsedMessage.messageId,
    });

    if (duplicateCheck.isDuplicate) {
      logger.logNodeSuccess("6.5. Check Duplicate Message (Early)", {
        isDuplicate: true,
        reason: duplicateCheck.reason,
        timeSinceMs: duplicateCheck.recentMessage?.timeSinceMs,
      });

      console.warn(
        `⚠️ [chatbotFlow] Duplicate message detected early for ${parsedMessage.phone}, skipping processing before Redis push`,
      );

      logger.finishExecution("success");
      return { success: true, skipped: true, reason: "duplicate_message" };
    }

    logger.logNodeSuccess("6.5. Check Duplicate Message (Early)", {
      isDuplicate: false,
    });

    // NODE 7: Push to Redis (configurable)
    if (shouldExecuteNode("push_to_redis", nodeStates)) {
      logger.logNodeStart("7. Push to Redis", normalizedMessage);

      try {
        await pushToRedis({ ...normalizedMessage, clientId: config.id });
        logger.logNodeSuccess("7. Push to Redis", { success: true });

        // Update debounce timestamp (resets the 10s timer)
        const debounceKey = `debounce:${config.id}:${parsedMessage.phone}`;
        await setWithExpiry(debounceKey, String(Date.now()), 15); // 15s TTL (buffer above 10s delay)
      } catch (redisError) {
        logger.logNodeError("7. Push to Redis", redisError);
        // Continua mesmo com erro Redis (graceful degradation)
      }
    } else {
      logger.logNodeSuccess("7. Push to Redis", {
        skipped: true,
        reason: "node disabled",
      });
    }

    // NODE 8: Save User Message
    logger.logNodeStart("8. Save Chat Message (User)", {
      phone: parsedMessage.phone,
      type: "user",
    });

    // Para imagens, salvar uma versão simplificada no histórico
    let messageForHistory = normalizedMessage.content;
    if (parsedMessage.type === "image") {
      messageForHistory =
        parsedMessage.content && parsedMessage.content.trim().length > 0
          ? `[Imagem recebida] ${parsedMessage.content}`
          : "[Imagem recebida]";
    }

    // NODE 8.5: Save Chat Message (User)
    // 📎 Include media metadata for displaying real files in conversation
    // 📱 Include wamid for WhatsApp message reactions
    logger.logNodeStart("8.5. Save Chat Message (User)", {
      phone: parsedMessage.phone,
      type: "user",
    });

    await saveChatMessage({
      phone: parsedMessage.phone,
      message: messageForHistory,
      type: "user",
      clientId: config.id, // 🔐 Multi-tenant: Associa mensagem ao cliente
      mediaMetadata,
      wamid: parsedMessage.messageId, // Store WhatsApp message ID for reactions
    });
    logger.logNodeSuccess("8.5. Save Chat Message (User)", { saved: true });

    // NODE 9: Batch Messages (configurable - can be disabled)
    let batchedContent: string;

    const batchingEnabled =
      shouldExecuteNode("batch_messages", nodeStates) &&
      (config.settings.batchingDelaySeconds ?? 0) > 0;

    if (batchingEnabled) {
      logger.logNodeStart("9. Batch Messages", { phone: parsedMessage.phone });
      batchedContent = await batchMessages(
        parsedMessage.phone,
        config.id,
        config.settings.batchingDelaySeconds, // 🤖 Use agent config
      );
      logger.logNodeSuccess("9. Batch Messages", {
        contentLength: batchedContent?.length || 0,
      });
    } else {
      const reason = !shouldExecuteNode("batch_messages", nodeStates)
        ? "node disabled"
        : "batching_delay_zero";
      logger.logNodeSuccess("9. Batch Messages", { skipped: true, reason });
      batchedContent = normalizedMessage.content;
    }

    if (!batchedContent || batchedContent.trim().length === 0) {
      if (batchingEnabled) {
        logger.logNodeSuccess("9. Batch Messages", {
          skipped: true,
          reason: "another_execution_is_collecting_batch",
        });
        logger.finishExecution("success");
        return {
          success: true,
          skipped: true,
          reason: "batch_collector_active",
        };
      }

      logger.logNodeWarning("9. Batch Messages", {
        warning: "empty_batch_content",
        fallbackToNormalized: true,
        normalizedContentLength: normalizedMessage.content?.length || 0,
      });

      batchedContent = normalizedMessage.content?.trim() || "";

      if (!batchedContent) {
        traceLogger.setError("empty_content_after_batch");
        logger.finishExecution("error");
        return { success: false, error: "empty_content_after_batch" };
      }
    }

    // ═════════════════════════════════════════════════════════════════
    // 🚀 NODE 9.5: FAST TRACK ROUTER — DESATIVADO GLOBALMENTE
    // ═════════════════════════════════════════════════════════════════
    // Bypass total: fluxo segue sempre pelo caminho padrão (history + RAG).
    // Implementação dormente em src/nodes/fastTrackRouter.ts (preservada
    // caso queira reativar; basta restaurar o bloco abaixo).
    const fastTrackResult: any = null;
    const isFastTrack = false;
    logger.logNodeSuccess("9.5. Fast Track Router", {
      skipped: true,
      reason: "globally_disabled",
    });

    /* DESATIVADO — manter dormente até decisão de reativar
    if (shouldExecuteNode("fast_track_router", nodeStates)) {
      logger.logNodeStart("9.5. Fast Track Router", {
        messageLength: batchedContent.length,
      });

      const { fastTrackRouter } = await import("@/nodes/fastTrackRouter");
      fastTrackResult = await fastTrackRouter({
        clientId: config.id,
        phone: parsedMessage.phone,
        message: batchedContent,
      });

      isFastTrack = fastTrackResult.shouldFastTrack;

      logger.logNodeSuccess("9.5. Fast Track Router", {
        shouldFastTrack: fastTrackResult.shouldFastTrack,
        reason: fastTrackResult.reason,
        topic: fastTrackResult.topic,
        similarity: fastTrackResult.similarity,
        matchedCanonical: fastTrackResult.matchedCanonical,
        matchedExample: fastTrackResult.matchedExample,
        matchedKeyword: fastTrackResult.matchedKeyword,
        catalogSize: fastTrackResult.catalogSize,
        routerModel: fastTrackResult.routerModel,
      });
    } else {
      logger.logNodeSuccess("9.5. Fast Track Router", {
        skipped: true,
        reason: "node disabled",
      });
    }
    */

    // ═════════════════════════════════════════════════════════════════
    // 🚀 NODE 15: CHECK INTERACTIVE FLOW (Phase 4)
    // ═════════════════════════════════════════════════════════════════
    // REMOVED: Triggers are no longer checked here
    // Flows are ONLY executed when status is already 'fluxo_inicial'
    // Status must be manually set to 'fluxo_inicial' to enter a flow

    // NODE 10 & 11: Get Chat History + RAG Context (configurable)
    // 🚀 Fast Track: Skip if in fast track mode
    let chatHistory2: any[] = [];
    let ragContext: string = "";
    let ragTraceData: {
      chunkIds: string[];
      similarityScores: number[];
      topK: number;
      threshold: number;
      strategy: string;
    } | null = null;

    // Check if we should fetch chat history
    const shouldGetHistory =
      shouldExecuteNode("get_chat_history", nodeStates) && !isFastTrack; // Skip if fast track

    if (shouldGetHistory) {
      logger.logNodeStart("10. Get Chat History", {
        phone: parsedMessage.phone,
      });
    } else if (isFastTrack) {
      logger.logNodeSuccess("10. Get Chat History", {
        skipped: true,
        reason: "fast_track",
      });
    }

    // Check if we should fetch RAG context.
    // ragMode "on_demand" exposes buscar_conhecimento as a tool the model can
    // call when it needs the knowledge base; "always_inject" fetches and
    // injects RAG context into every message instead (no tool call needed).
    const shouldUseKnowledgeTool =
      config.settings.enableRAG &&
      config.settings.ragMode === "on_demand" &&
      !isFastTrack;
    const shouldGetRAG =
      shouldExecuteNode("get_rag_context", nodeStates) &&
      config.settings.enableRAG &&
      !shouldUseKnowledgeTool &&
      !isFastTrack; // Skip if fast track

    if (shouldGetRAG) {
      traceLogger.markStage("embedding_started", {
        queryLength: batchedContent.length,
      });
      traceLogger.markStage("retrieval_started", {
        queryLength: batchedContent.length,
      });
    }

    if (shouldGetRAG && isFastTrack) {
      logger.logNodeSuccess("11. Get RAG Context", {
        skipped: true,
        reason: "fast_track",
      });
    }

    if (shouldGetHistory || shouldGetRAG) {
      if (shouldGetHistory && shouldGetRAG) {
        // Both enabled - fetch in parallel
        logger.logNodeStart("11. Get RAG Context", {
          queryLength: batchedContent.length,
        });

        const [historyResult, rag] = await Promise.all([
          getChatHistory({
            phone: parsedMessage.phone,
            clientId: config.id,
            maxHistory: config.settings.maxChatHistory,
            maxHistoryTokens: config.settings.maxHistoryTokens,
          }),
          getRAGContextWithTrace({
            query: batchedContent,
            clientId: config.id,
            openaiApiKey: config.apiKeys.openaiApiKey,
            similarityThreshold: config.activeAgent?.rag_threshold,
            maxResults: config.activeAgent?.rag_max_results,
            clientConfig: {
              primaryModelProvider: config.primaryProvider,
              openaiModel: config.models.openaiModel,
              groqModel: config.models.groqModel,
            },
            phone: parsedMessage.phone,
          }),
        ]);

        chatHistory2 = historyResult.messages;
        ragContext = rag.context;
        ragTraceData = rag.traceData;

        // 📊 Log com estatísticas detalhadas para monitoramento do histórico
        logger.logNodeSuccess("10. Get Chat History", {
          messageCount: historyResult.stats.messageCount,
          totalPromptSize: historyResult.stats.totalPromptSize,
          maxHistoryRequested: historyResult.stats.maxHistoryRequested,
          durationMs: historyResult.stats.durationMs,
        });
        logger.logNodeSuccess("11. Get RAG Context", {
          contextLength: ragContext.length,
        });
      } else if (shouldGetHistory) {
        // Only history enabled
        const historyResult = await getChatHistory({
          phone: parsedMessage.phone,
          clientId: config.id,
          maxHistory: config.settings.maxChatHistory,
          maxHistoryTokens: config.settings.maxHistoryTokens,
        });
        chatHistory2 = historyResult.messages;

        // 📊 Log com estatísticas detalhadas para monitoramento do histórico
        logger.logNodeSuccess("10. Get Chat History", {
          messageCount: historyResult.stats.messageCount,
          totalPromptSize: historyResult.stats.totalPromptSize,
          maxHistoryRequested: historyResult.stats.maxHistoryRequested,
          durationMs: historyResult.stats.durationMs,
        });
        logger.logNodeSuccess("11. Get RAG Context", {
          skipped: true,
          reason: "node disabled or config disabled",
        });
      } else if (shouldGetRAG) {
        // Only RAG enabled (rare case)
        logger.logNodeStart("11. Get RAG Context", {
          queryLength: batchedContent.length,
        });
        const ragResult = await getRAGContextWithTrace({
          query: batchedContent,
          clientId: config.id,
          openaiApiKey: config.apiKeys.openaiApiKey,
          similarityThreshold: config.activeAgent?.rag_threshold,
          maxResults: config.activeAgent?.rag_max_results,
          clientConfig: {
            primaryModelProvider: config.primaryProvider,
            openaiModel: config.models.openaiModel,
            groqModel: config.models.groqModel,
          },
          phone: parsedMessage.phone,
        });
        ragContext = ragResult.context;
        ragTraceData = ragResult.traceData;
        logger.logNodeSuccess("10. Get Chat History", {
          skipped: true,
          reason: "node disabled",
        });
        logger.logNodeSuccess("11. Get RAG Context", {
          contextLength: ragContext.length,
        });
      }
    } else {
      // Both disabled
      logger.logNodeSuccess("10. Get Chat History", {
        skipped: true,
        reason: "node disabled",
      });
      logger.logNodeSuccess("11. Get RAG Context", {
        skipped: true,
        reason: "node disabled or config disabled",
      });
    }

    if (shouldGetRAG) {
      traceLogger.markStage("embedding_completed", {
        chunkCount: ragTraceData?.chunkIds.length ?? 0,
      });
      traceLogger.markStage("retrieval_completed", {
        contextLength: ragContext.length,
        chunkCount: ragTraceData?.chunkIds.length ?? 0,
      });

      if (ragTraceData) {
        traceLogger.setRetrievalData({
          chunkIds: ragTraceData.chunkIds,
          similarityScores: ragTraceData.similarityScores,
          topK: ragTraceData.topK,
          threshold: ragTraceData.threshold,
          strategy: ragTraceData.strategy,
        });
      }
    }

    // 🔧 Phase 1: Check Conversation Continuity (configurable)
    // 🚀 Fast Track: Skip if in fast track mode
    let continuityInfo: any;

    if (shouldExecuteNode("check_continuity", nodeStates) && !isFastTrack) {
      logger.logNodeStart("10.5. Check Continuity", {
        phone: parsedMessage.phone,
      });
      continuityInfo = await checkContinuity({
        phone: parsedMessage.phone,
        clientId: config.id,
      });
      logger.logNodeSuccess("10.5. Check Continuity", {
        isNew: continuityInfo.isNewConversation,
        hoursSince: continuityInfo.hoursSinceLastMessage,
      });
    } else {
      const skipReason = isFastTrack ? "fast_track" : "node disabled";
      logger.logNodeSuccess("10.5. Check Continuity", {
        skipped: true,
        reason: skipReason,
      });
      continuityInfo = {
        isNewConversation: false,
        hoursSinceLastMessage: 0,
        greetingInstruction: "", // No special greeting instruction
      };
    }

    // 🔧 Phase 2: Classify User Intent (configurable)
    // 🚀 Fast Track: Skip if in fast track mode
    let intentInfo: any;

    if (shouldExecuteNode("classify_intent", nodeStates) && !isFastTrack) {
      logger.logNodeStart("10.6. Classify Intent", {
        messageLength: batchedContent.length,
      });
      intentInfo = await classifyIntent({
        message: batchedContent,
        clientId: config.id,
        // groqApiKey removed - Gateway uses shared config
      });
      logger.logNodeSuccess("10.6. Classify Intent", {
        intent: intentInfo.intent,
        confidence: intentInfo.confidence,
        usedLLM: intentInfo.usedLLM,
      });
    } else {
      const skipReason = isFastTrack ? "fast_track" : "node disabled";
      logger.logNodeSuccess("10.6. Classify Intent", {
        skipped: true,
        reason: skipReason,
      });
      intentInfo = {
        intent: "outro",
        confidence: "medium",
        usedLLM: false,
      };
    }

    const { data: supportModeConfig } = await supabase
      .from("bot_configurations")
      .select("config_value")
      .eq("client_id", config.id)
      .eq("config_key", "support_mode:enabled")
      .maybeSingle();

    const supportModeEnabled = supportModeConfig?.config_value === true;
    const shouldCaptureSupportCase =
      supportModeEnabled &&
      isLikelySupportMessage(batchedContent, intentInfo.intent);

    // NODE 12: Generate AI Response (com config do cliente + greeting instruction)
    // 🚀 Fast Track: Disable datetime and tools if in fast track mode
    // 🚀 Fast Track: Use canonical question for cache-friendly prompts
    const messageForAI =
      isFastTrack && fastTrackResult?.matchedCanonical
        ? fastTrackResult.matchedCanonical
        : batchedContent;

    logger.logNodeStart("12. Generate AI Response", {
      messageLength: messageForAI.length,
      historyCount: chatHistory2.length,
      fastTrack: isFastTrack,
      usedCanonical:
        isFastTrack && fastTrackResult?.matchedCanonical ? true : false,
      promptPreview:
        messageForAI.substring(0, 100) +
        (messageForAI.length > 100 ? "..." : ""),
      includeDateTimeInfo: !isFastTrack,
      enableTools: !isFastTrack || !fastTrackResult?.catalogSize,
      conversationId: conversation?.id || null, // ✨ FASE 8: Track conversation
    });

    // V2: resolve policy state before LLM call (Sprint 2 — logging + persistence)
    const v2PolicyResolution = config.agentV2?.enabled
      ? resolvePolicy(messageForAI, config, customer.metadata)
      : null;
    if (v2PolicyResolution) {
      console.log("[PolicyEngine V2]", JSON.stringify(v2PolicyResolution));
    }

    // Capture system prompt and history for LLM observability
    const activeSystemPrompt =
      config.activeAgent?.compiled_system_prompt ??
      config.prompts.systemPrompt ??
      "";
    const historyForTrace = chatHistory2.slice(-15).map((m: any) => ({
      role: m.role ?? m.type ?? "unknown",
      content:
        typeof m.content === "string"
          ? m.content.substring(0, 1_000)
          : Array.isArray(m.content)
          ? m.content
              .map((c: any) =>
                c?.type === "text"
                  ? c.text?.substring(0, 500)
                  : `[${c?.type ?? "block"}]`,
              )
              .join(" ")
          : JSON.stringify(m.content).substring(0, 500),
    }));

    traceLogger.markStage("generation_started", {
      fastTrack: isFastTrack,
      toolsEnabled: !isFastTrack || !fastTrackResult?.catalogSize,
      systemPrompt: activeSystemPrompt,
      systemPromptLength: activeSystemPrompt.length,
      historyCount: chatHistory2.length,
      historyMessages: historyForTrace,
      ragContext: ragContext.substring(0, 3_000),
      ragContextLength: ragContext.length,
      userMessage: messageForAI.substring(0, 2_000),
    });

    let aiResponse: Awaited<ReturnType<typeof generateAIResponse>>;
    try {
      aiResponse = await generateAIResponse({
        message: messageForAI, // 🚀 Use canonical for cache hits
        chatHistory: chatHistory2,
        ragContext,
        customerName: parsedMessage.name,
        contactMetadata: customer.metadata,
        config, // 🔐 Passa config com systemPrompt e groqApiKey
        greetingInstruction: continuityInfo.greetingInstruction, // 🔧 Phase 1: Inject greeting
        includeDateTimeInfo: !isFastTrack, // 🚀 Fast Track: Disable datetime for cache
        enableTools: !isFastTrack || !fastTrackResult?.catalogSize, // 🚀 Fast Track: Disable tools for cache
        conversationId: conversation?.id, // ✨ FASE 8: Conversation ID for unified tracking
        phone: parsedMessage.phone, // ✨ FASE 8: Phone number for analytics
        supportModeEnabled,
      });

      logger.logNodeSuccess("12. Generate AI Response", {
        contentLength: aiResponse.content?.length || 0,
        hasToolCalls: !!aiResponse.toolCalls,
        toolCount: aiResponse.toolCalls?.length || 0,
        provider: aiResponse.provider || null,
        model: aiResponse.model || null,
        requestId: aiResponse.requestId || null,
        wasCached: aiResponse.wasCached || false,
        wasFallback: aiResponse.wasFallback || false,
        fallbackReason: aiResponse.fallbackReason || null,
        primaryAttemptedProvider: aiResponse.primaryAttemptedProvider || null,
        primaryAttemptedModel: aiResponse.primaryAttemptedModel || null,
        fallbackUsedProvider: aiResponse.fallbackUsedProvider || null,
        fallbackUsedModel: aiResponse.fallbackUsedModel || null,
      });
    } catch (aiError) {
      logger.logNodeError("12. Generate AI Response", aiError);

      const firstName = (parsedMessage.name || "").trim().split(/\s+/)[0] || "";
      const greeting = firstName ? `Oi, ${firstName}.` : "Oi.";
      const errorMessage =
        aiError instanceof Error ? aiError.message : "ai_generation_failed";
      const normalizedError = errorMessage.toLowerCase();

      let fallbackCategory:
        | "quota"
        | "rate_limit"
        | "timeout"
        | "provider_unavailable"
        | "generic" = "generic";

      if (
        /(quota|insufficient_quota|billing|exceeded your current quota)/i.test(
          normalizedError,
        )
      ) {
        fallbackCategory = "quota";
      } else if (/(rate limit|429|too many requests)/i.test(normalizedError)) {
        fallbackCategory = "rate_limit";
      } else if (
        /(timeout|timed out|etimedout|aborted|deadline)/i.test(normalizedError)
      ) {
        fallbackCategory = "timeout";
      } else if (
        /(service unavailable|temporarily unavailable|overloaded|provider)/i.test(
          normalizedError,
        )
      ) {
        fallbackCategory = "provider_unavailable";
      }

      const fallbackText =
        fallbackCategory === "quota"
          ? `${greeting} Estou com indisponibilidade temporaria no provedor principal de IA agora. Posso seguir seu atendimento por fluxo de contingencia com informacoes de horarios, planos e como iniciar. Voce prefere horarios ou valores primeiro?`
          : `${greeting} Estou com uma instabilidade momentanea para gerar a resposta completa, mas posso te ajudar agora com informacoes de horarios, planos e como iniciar. Voce prefere que eu te passe os horarios primeiro ou os valores?`;

      aiResponse = {
        content: fallbackText,
        finished: true,
        model: "fallback_local",
        wasFallback: true,
        fallbackReason: `${fallbackCategory}:${errorMessage}`,
        primaryAttemptedProvider: config.primaryProvider,
        primaryAttemptedModel:
          config.primaryProvider === "groq"
            ? config.models.groqModel
            : config.models.openaiModel,
      };

      logger.logNodeWarning("12. Generate AI Response", {
        warning: "ai_generation_failed_using_local_fallback",
        error: errorMessage,
        fallbackCategory,
        fallbackLength: fallbackText.length,
      });
    }

    // V2: persist policy_context after AI response (fire-and-forget — not critical)
    if (
      v2PolicyResolution &&
      config.agentV2?.statePersistenceEnabled &&
      conversation?.id
    ) {
      void supabase
        .from("conversations")
        .update({
          policy_context: {
            state: v2PolicyResolution.state,
            capability: v2PolicyResolution.capability,
            missing_slots: v2PolicyResolution.missing_slots,
            collected_slots: v2PolicyResolution.collected_slots,
            allowed_tools: [],
            version: "v2",
            last_updated_at: new Date().toISOString(),
          },
        })
        .eq("id", conversation.id)
        .eq("client_id", config.id)
        .then(({ error }: { error: Error | null }) => {
          if (error)
            console.error(
              "[PolicyEngine V2] Failed to persist policy_context:",
              error.message,
            );
        });
    }

    // If the user repeats the same message, a cached identical response is expected.
    // In those cases, we should not force variation (which breaks cache and UX).
    const normalizedCurrentMessage = batchedContent.trim();
    const lastUserMessage = [...chatHistory2]
      .reverse()
      .find(
        (msg) =>
          msg?.role === "user" &&
          typeof msg?.content === "string" &&
          msg.content.trim().length > 0,
      )
      ?.content?.trim();
    const isSameUserMessageAsLast =
      typeof lastUserMessage === "string" &&
      lastUserMessage.length > 0 &&
      lastUserMessage === normalizedCurrentMessage;
    const skipRepetitionDetectionReason =
      aiResponse.wasCached === true
        ? "cache_hit"
        : isSameUserMessageAsLast
        ? "same_user_message"
        : null;

    // 🔧 Phase 3: Detect Repetition and regenerate if needed (configurable)
    if (
      shouldExecuteNode("detect_repetition", nodeStates) &&
      aiResponse.content &&
      aiResponse.content.trim().length > 0
    ) {
      if (skipRepetitionDetectionReason) {
        logger.logNodeSuccess("12.5. Detect Repetition", {
          skipped: true,
          reason: skipRepetitionDetectionReason,
        });
      } else {
        logger.logNodeStart("12.5. Detect Repetition", {
          responseLength: aiResponse.content.length,
        });

        const repetitionCheck = await detectRepetition({
          phone: parsedMessage.phone,
          clientId: config.id,
          proposedResponse: aiResponse.content,
        });

        logger.logNodeSuccess("12.5. Detect Repetition", {
          isRepetition: repetitionCheck.isRepetition,
          similarity: repetitionCheck.similarityScore,
        });

        if (repetitionCheck.isRepetition) {
          const originalResponse = aiResponse.content;

          // Regenerate with anti-repetition instruction
          logger.logNodeStart("12.6. Regenerate with Variation", {
            originalResponsePreview: originalResponse.substring(0, 150) + "...",
          });

          // Create a stronger variation instruction
          const variationInstruction =
            (continuityInfo.greetingInstruction || "") +
            "\n\n🔴 ALERTA CRÍTICO DE REPETIÇÃO: Você DEVE criar uma resposta COMPLETAMENTE DIFERENTE da anterior. " +
            "Sua resposta anterior foi muito similar às respostas passadas. " +
            "REQUISITOS OBRIGATÓRIOS:\n" +
            "1. Use palavras e frases DIFERENTES\n" +
            "2. Mude a ESTRUTURA da resposta (ordem das ideias, número de parágrafos)\n" +
            "3. Varie o ESTILO (mais formal/informal, mais direta/explicativa)\n" +
            "4. Se possível, aborde o assunto por um ÂNGULO DIFERENTE\n" +
            "5. NÃO copie frases ou expressões que você já usou recentemente";

          const variedResponse = await generateAIResponse({
            message: batchedContent,
            chatHistory: chatHistory2,
            ragContext,
            customerName: parsedMessage.name,
            contactMetadata: customer.metadata,
            config: {
              ...config,
              settings: {
                ...config.settings,
                temperature: Math.min(
                  1.0,
                  (config.settings.temperature || 0.7) + 0.3,
                ), // Increase temperature for more variation
              },
            },
            greetingInstruction: variationInstruction,
          });

          // Check if the regenerated response is still too similar
          const newSimilarity = await detectRepetition({
            phone: parsedMessage.phone,
            clientId: config.id,
            proposedResponse: variedResponse.content || "",
          });

          // Use the varied response
          aiResponse.content = variedResponse.content;
          aiResponse.toolCalls = variedResponse.toolCalls;

          logger.logNodeSuccess("12.6. Regenerate with Variation", {
            originalLength: originalResponse.length,
            newLength: variedResponse.content?.length || 0,
            originalPreview: originalResponse.substring(0, 100),
            newPreview: (variedResponse.content || "").substring(0, 100),
            newSimilarity: newSimilarity.similarityScore,
            stillRepetitive: newSimilarity.isRepetition,
          });

          if (newSimilarity.isRepetition) {
          } else {
          }
        } else {
        }
      }
    } else if (!shouldExecuteNode("detect_repetition", nodeStates)) {
      logger.logNodeSuccess("12.5. Detect Repetition", {
        skipped: true,
        reason: "node disabled",
      });
    }

    // 📊 Log usage to database for analytics
    if (aiResponse.usage && aiResponse.provider) {
      try {
        if (aiResponse.provider === "openai") {
          await logOpenAIUsage(
            config.id, // client_id
            undefined, // conversation_id (não temos ainda)
            parsedMessage.phone,
            aiResponse.model || "gpt-4o",
            aiResponse.usage,
          );
        } else if (aiResponse.provider === "groq") {
          await logGroqUsage(
            config.id, // client_id
            undefined, // conversation_id (não temos ainda)
            parsedMessage.phone,
            aiResponse.model || "llama-3.3-70b-versatile",
            aiResponse.usage,
          );
        }
      } catch (usageError) {
        // Failed to log usage - non-critical
      }
    } else {
    }

    // 🔧 Tool Calls Processing
    // NODE 12.6: LLM-assisted CRM intent/urgency classification (optional, feature-flagged)
    if (crmCardId && batchedContent && batchedContent.trim().length > 0) {
      try {
        console.log(
          `[chatbotFlow] 🧠 CRM intent classification starting | cardId=${crmCardId} messageLength=${
            batchedContent.trim().length
          }`,
        );
        const intentSignal = await classifyCRMIntent({
          clientId: config.id,
          message: batchedContent,
          conversationId: conversation?.id,
          phone: parsedMessage.phone,
        });

        console.log(
          `[chatbotFlow] 🧠 CRM intent result: enabled=${intentSignal.enabled} intent=${intentSignal.intent} urgency=${intentSignal.urgencyLevel} confidence=${intentSignal.confidence} reason=${intentSignal.reason} llmUsed=${intentSignal.llmUsed}`,
        );

        if (intentSignal.enabled) {
          const baseTriggerData = {
            message_text: batchedContent,
            message_type: parsedMessage.type,
            confidence: intentSignal.confidence,
            threshold: intentSignal.threshold,
            source: intentSignal.llmUsed ? "llm" : "fallback",
            fallback_used: intentSignal.fallbackUsed,
            classifier_reason: intentSignal.reason,
          };

          if (intentSignal.intent && intentSignal.intent !== "unknown") {
            await emitCrmAutomationEvent({
              clientId: config.id,
              cardId: crmCardId,
              triggerType: "intent_detected",
              dedupeKey: `intent_detected:${crmCardId}:${
                parsedMessage.messageId || Date.now()
              }`,
              triggerData: {
                ...baseTriggerData,
                intent: intentSignal.intent,
              },
            });
          }

          if (intentSignal.urgencyLevel) {
            await emitCrmAutomationEvent({
              clientId: config.id,
              cardId: crmCardId,
              triggerType: "urgency_detected",
              dedupeKey: `urgency_detected:${crmCardId}:${
                parsedMessage.messageId || Date.now()
              }`,
              triggerData: {
                ...baseTriggerData,
                urgency_level: intentSignal.urgencyLevel,
              },
            });
          }
        }
      } catch (intentError) {
        console.warn(
          "[chatbotFlow] CRM intent classification error:",
          intentError,
        );
      }
    } else {
      console.log(
        `[chatbotFlow] 🧠 CRM intent classification SKIPPED | crmCardId=${
          crmCardId ?? "undefined"
        } batchedContentLength=${batchedContent?.trim().length ?? 0}`,
      );
    }

    let metadataToolTriggered = false;
    // Set whenever the model produced at least one tool call this turn.
    // Used below to recover a real text answer when the model emits a tool
    // call with no accompanying message text (common for small/reasoning
    // models on the Responses API — the tool call and the visible reply
    // don't always come back in the same turn).
    let toolCallsHandled = false;

    // Collects snapshots of every follow-up AI call made after a tool result
    // (buscar_conhecimento, buscar_documento text-file path, etc.).
    // Saved to the trace so the Prompt tab can show the full agentic chain.
    const followUpSteps: Array<{
      toolName: string;
      toolArgs: Record<string, unknown>;
      toolResultSummary: Record<string, unknown>;
      requestPayload: unknown | null;
      reasoning: string | null;
      response: string;
    }> = [];

    if (aiResponse.toolCalls && aiResponse.toolCalls.length > 0) {
      const uniqueToolCalls = dedupeToolCalls(aiResponse.toolCalls);
      toolCallsHandled = uniqueToolCalls.length > 0;
      if (uniqueToolCalls.length !== aiResponse.toolCalls.length) {
        console.warn("[chatbotFlow] Duplicate tool calls ignored", {
          originalCount: aiResponse.toolCalls.length,
          dedupedCount: uniqueToolCalls.length,
          toolNames: uniqueToolCalls.map((toolCall) => toolCall.function.name),
        });
      }

      aiResponse.toolCalls = uniqueToolCalls;
      const allowedToolNames = getAllowedToolNames({
        config,
        contactMetadata: customer.metadata,
        enableTools: !isFastTrack || !fastTrackResult?.catalogSize,
      });

      for (const toolCall of uniqueToolCalls) {
        if (!allowedToolNames.has(toolCall.function.name)) {
          const tcRejectedAt = new Date();
          traceLogger.logToolCall({
            toolName: toolCall.function.name,
            toolCallId: toolCall.id,
            arguments: {},
            status: "rejected",
            errorMessage: "tool_not_allowed_for_agent",
            source: "agent",
            startedAt: tcRejectedAt,
            completedAt: new Date(),
          });
          logger.logNodeWarning("15. Tool Call Rejected", {
            toolName: toolCall.function.name,
            reason: "tool_not_allowed_for_agent",
            allowedTools: Array.from(allowedToolNames),
          });
          continue;
        }

        // Tool 1: transferir_atendimento
        if (
          toolCall.function.name === "transferir_atendimento" &&
          config.settings.enableHumanHandoff
        ) {
          const tcStart1 = new Date();
          let handoffNoticeSent = false;
          let handoffNoticeWamid: string | null = null;

          // Always notify the user before switching to human handoff.
          try {
            const handoffNotice =
              "Vou te conectar agora com nossa equipe para te atender melhor.";
            const { sendTextMessage } = await import("@/lib/meta");
            const { messageId } = await sendTextMessage(
              parsedMessage.phone,
              handoffNotice,
              config,
            );
            handoffNoticeWamid = messageId;
            handoffNoticeSent = true;

            await saveChatMessage({
              phone: parsedMessage.phone,
              message: handoffNotice,
              type: "ai",
              clientId: config.id,
              wamid: messageId,
              status: "sent",
            });
          } catch (handoffNoticeError) {
            console.warn(
              "[chatbotFlow] Failed to send handoff notice to user:",
              handoffNoticeError,
            );
          }

          // NODE 15: Handle Human Handoff
          logger.logNodeStart("15. Handle Human Handoff", {
            phone: parsedMessage.phone,
            customerName: parsedMessage.name,
          });
          await handleHumanHandoff({
            phone: parsedMessage.phone,
            customerName: parsedMessage.name,
            config, // 🔐 Passa config com notificationEmail
          });

          // 🎯 Update CRM status for human transfer
          try {
            await updateCRMCardStatus({
              clientId: config.id,
              phone: parsedMessage.phone,
              event: "transfer_human",
              conversationStatus: "transferido",
              metadata: {
                transferReason: "Solicitação do cliente via bot",
              },
            });
          } catch (crmError) {
            console.warn("[chatbotFlow] CRM status update error:", crmError);
          }

          traceLogger.logToolCall({
            toolName: "transferir_atendimento",
            toolCallId: toolCall.id,
            arguments: {},
            result: {
              transferred: true,
              email: config.notificationEmail,
              handoffNoticeSent,
              handoffNoticeWamid,
            },
            status: "success",
            source: "agent",
            startedAt: tcStart1,
            completedAt: new Date(),
          });
          traceLogger.setGenerationData({
            model: aiResponse.model || "unknown",
            tokensInput: aiResponse.usage?.prompt_tokens ?? 0,
            tokensOutput: aiResponse.usage?.completion_tokens ?? 0,
            costUsd: estimateTraceCostUsd(aiResponse),
            response: aiResponse.content || "",
          });
          traceLogger.markStage("sent");
          await flushTrace();

          logger.logNodeSuccess("15. Handle Human Handoff", {
            transferred: true,
            emailSent: true,
            notificationEmail: config.notificationEmail,
            handoffNoticeSent,
            handoffNoticeWamid,
          });
          logger.finishExecution("success");
          return { success: true, handedOff: true };
        }

        if (toolCall.function.name === "buscar_conhecimento") {
          const tcKnowledgeStart = new Date();
          logger.logNodeStart("15.4. Handle Knowledge Search", {
            phone: parsedMessage.phone,
            toolCallId: toolCall.id,
          });

          const args = JSON.parse(toolCall.function.arguments || "{}");
          const queryText =
            typeof args.query === "string" && args.query.trim().length > 0
              ? args.query.trim()
              : batchedContent;

          const knowledgeResult = await getRAGContextWithTrace({
            query: queryText,
            clientId: config.id,
            openaiApiKey: config.apiKeys.openaiApiKey,
            similarityThreshold: config.activeAgent?.rag_threshold,
            maxResults: config.activeAgent?.rag_max_results,
            clientConfig: {
              primaryModelProvider: config.primaryProvider,
              openaiModel: config.models.openaiModel,
              groqModel: config.models.groqModel,
            },
            phone: parsedMessage.phone,
          });

          ragTraceData = knowledgeResult.traceData;

          traceLogger.logToolCall({
            toolName: "buscar_conhecimento",
            toolCallId: toolCall.id,
            arguments: { query: queryText },
            result: {
              contextLength: knowledgeResult.context.length,
              chunks: knowledgeResult.traceData?.chunkIds.length ?? 0,
            },
            status: "success",
            source: "agent",
            startedAt: tcKnowledgeStart,
            completedAt: new Date(),
          });

          logger.logNodeSuccess("15.4. Handle Knowledge Search", {
            contextLength: knowledgeResult.context.length,
            chunks: knowledgeResult.traceData?.chunkIds.length ?? 0,
          });

          const followUpResponse = await generateAIResponse({
            message: batchedContent,
            chatHistory: chatHistory2,
            ragContext: knowledgeResult.context,
            customerName: parsedMessage.name,
            contactMetadata: customer.metadata,
            config,
            greetingInstruction: continuityInfo.greetingInstruction,
            enableTools: false,
            conversationId: conversation?.id,
            phone: parsedMessage.phone,
            supportModeEnabled,
          });

          // Track follow-up for observability
          followUpSteps.push({
            toolName: "buscar_conhecimento",
            toolArgs: { query: queryText },
            toolResultSummary: {
              contextLength: knowledgeResult.context.length,
              chunks: knowledgeResult.traceData?.chunkIds.length ?? 0,
            },
            requestPayload: followUpResponse.requestPayload ?? null,
            reasoning: followUpResponse.reasoning ?? null,
            response: followUpResponse.content ?? "",
          });

          aiResponse.content = followUpResponse.content;
          aiResponse.toolCalls = undefined;
          continue;
        }

        // Tool 2: buscar_documento (NEW)
        if (toolCall.function.name === "buscar_documento") {
          const tcStart2 = new Date();
          // NODE 15.5: Handle Document Search
          logger.logNodeStart("15.5. Handle Document Search", {
            phone: parsedMessage.phone,
            toolCallId: toolCall.id,
          });

          const { handleDocumentSearchToolCall } = await import(
            "@/nodes/handleDocumentSearchToolCall"
          );

          const documentSearchResult = await handleDocumentSearchToolCall({
            toolCall,
            phone: parsedMessage.phone,
            clientId: config.id,
            config,
            userMessage: batchedContent,
            contactMetadata: customer.metadata as Record<
              string,
              unknown
            > | null,
          });

          traceLogger.logToolCall({
            toolName: "buscar_documento",
            toolCallId: toolCall.id,
            arguments: JSON.parse(toolCall.function.arguments || "{}"),
            result: {
              success: documentSearchResult.success,
              documentsFound: documentSearchResult.documentsFound,
              documentsSent: documentSearchResult.documentsSent,
              gateDecision: documentSearchResult.documentGateDecision,
              gateReason: documentSearchResult.documentGateReason,
              selectedDocument: documentSearchResult.selectedDocument,
              suppressedDocumentsCount:
                documentSearchResult.suppressedDocumentsCount,
            },
            status: documentSearchResult.success ? "success" : "error",
            source: "agent",
            startedAt: tcStart2,
            completedAt: new Date(),
          });

          logger.logNodeSuccess("15.5. Handle Document Search", {
            success: documentSearchResult.success,
            documentsFound: documentSearchResult.documentsFound,
            documentsSent: documentSearchResult.documentsSent,
            filesSent: documentSearchResult.filesSent,
            gateDecision: documentSearchResult.documentGateDecision,
            gateReason: documentSearchResult.documentGateReason,
            selectedDocument: documentSearchResult.selectedDocument,
            suppressedDocumentsCount:
              documentSearchResult.suppressedDocumentsCount,
          });

          if (
            documentSearchResult.useMessageAsReply &&
            documentSearchResult.message?.trim().length
          ) {
            aiResponse.content = documentSearchResult.message.trim();
            aiResponse.toolCalls = undefined;
          }

          // Se enviou documentos, finalizar (mensagens já foram salvas em handleDocumentSearchToolCall)
          if (
            documentSearchResult.documentsSent &&
            documentSearchResult.documentsSent > 0
          ) {
            traceLogger.setGenerationData({
              model: aiResponse.model || "unknown",
              tokensInput: aiResponse.usage?.prompt_tokens ?? 0,
              tokensOutput: aiResponse.usage?.completion_tokens ?? 0,
              costUsd: estimateTraceCostUsd(aiResponse),
              response: aiResponse.content || "",
            });
            traceLogger.markStage("sent");
            await flushTrace();
            logger.finishExecution("success");
            return {
              success: true,
              messagesSent: documentSearchResult.documentsSent,
            };
          }

          // Se encontrou arquivos de texto mas não enviou anexos, fazer segunda chamada à IA
          // com o conteúdo dos documentos para gerar resposta adequada
          if (
            documentSearchResult.textFilesFound &&
            documentSearchResult.textFilesFound > 0 &&
            documentSearchResult.message
          ) {
            console.log(
              `📄 [NODE 15.6] Text files found (${documentSearchResult.textFilesFound}), making follow-up AI call with document content (${documentSearchResult.message.length} chars)`,
            );

            logger.logNodeStart("15.6. Follow-up AI with Document Content", {
              textFilesFound: documentSearchResult.textFilesFound,
              messageLength: documentSearchResult.message.length,
            });

            const followUpResponse = await generateAIResponse({
              message: batchedContent,
              chatHistory: chatHistory2,
              ragContext: documentSearchResult.message,
              customerName: parsedMessage.name,
              contactMetadata: customer.metadata,
              config,
              greetingInstruction: continuityInfo.greetingInstruction,
              enableTools: false,
            });

            // Track follow-up for observability
            followUpSteps.push({
              toolName: "buscar_documento",
              toolArgs: JSON.parse(toolCall.function.arguments || "{}"),
              toolResultSummary: {
                textFilesFound: documentSearchResult.textFilesFound,
                gateDecision: documentSearchResult.documentGateDecision,
                contextLength: documentSearchResult.message?.length ?? 0,
              },
              requestPayload: followUpResponse.requestPayload ?? null,
              reasoning: followUpResponse.reasoning ?? null,
              response: followUpResponse.content ?? "",
            });

            aiResponse.content = followUpResponse.content;
            aiResponse.toolCalls = undefined;

            console.log(
              `✅ [NODE 15.6] Follow-up AI response generated: ${
                followUpResponse.content?.length || 0
              } chars, preview: "${(followUpResponse.content || "").substring(
                0,
                120,
              )}..."`,
            );

            logger.logNodeSuccess("15.6. Follow-up AI with Document Content", {
              responseLength: followUpResponse.content?.length || 0,
              responsePreview: (followUpResponse.content || "").substring(
                0,
                100,
              ),
            });
          } else {
            console.log(
              `⚠️ [NODE 15.5] No text files found and no documents sent. textFilesFound=${
                documentSearchResult.textFilesFound
              }, documentsSent=${
                documentSearchResult.documentsSent
              }, hasMessage=${!!documentSearchResult.message}`,
            );
          }
          // Se não encontrou nada, aiResponse.content ficará vazio
          // e o fluxo sairá normalmente na verificação da linha abaixo
        }

        // Tool 3: enviar_resposta_em_audio (NEW - TTS)
        if (toolCall.function.name === "enviar_resposta_em_audio") {
          const tcStart3 = new Date();
          // NODE 15.7: Handle Audio Tool Call
          logger.logNodeStart("15.7. Handle Audio Tool Call (TTS)", {
            phone: parsedMessage.phone,
            toolCallId: toolCall.id,
          });

          const { handleAudioToolCall } = await import(
            "@/handlers/handleAudioToolCall"
          );

          // Parse argumentos da tool
          const args = JSON.parse(toolCall.function.arguments || "{}");
          const textoParaAudio = args.texto_para_audio || "";

          if (!textoParaAudio || textoParaAudio.trim().length === 0) {
            traceLogger.logToolCall({
              toolName: "enviar_resposta_em_audio",
              toolCallId: toolCall.id,
              arguments: args,
              status: "rejected",
              errorMessage: "no_text_provided",
              source: "agent",
              startedAt: tcStart3,
              completedAt: new Date(),
            });
            logger.logNodeWarning("15.7. Handle Audio Tool Call (TTS)", {
              warning:
                "No text provided in texto_para_audio argument, skipping",
              args,
            });
            continue;
          }

          const audioResult = await handleAudioToolCall({
            aiResponseText: textoParaAudio,
            phone: parsedMessage.phone,
            clientId: config.id,
            config,
          });

          traceLogger.logToolCall({
            toolName: "enviar_resposta_em_audio",
            toolCallId: toolCall.id,
            arguments: { texto_para_audio: textoParaAudio.slice(0, 200) },
            result: {
              sentAsAudio: audioResult.sentAsAudio,
              messageId: audioResult.messageId,
            },
            status: audioResult.success ? "success" : "error",
            source: "agent",
            startedAt: tcStart3,
            completedAt: new Date(),
          });

          logger.logNodeSuccess("15.7. Handle Audio Tool Call (TTS)", {
            success: audioResult.success,
            sentAsAudio: audioResult.sentAsAudio,
            messageId: audioResult.messageId,
          });

          // Se enviou áudio com sucesso, terminar fluxo
          if (audioResult.sentAsAudio) {
            traceLogger.setGenerationData({
              model: aiResponse.model || "unknown",
              tokensInput: aiResponse.usage?.prompt_tokens ?? 0,
              tokensOutput: aiResponse.usage?.completion_tokens ?? 0,
              costUsd: estimateTraceCostUsd(aiResponse),
              response: aiResponse.content || "",
            });
            traceLogger.markStage("sent");
            await flushTrace();
            logger.finishExecution("success");
            return {
              success: true,
              sentAsAudio: true,
              messagesSent: 1,
            };
          }

          // Se falhou mas enviou texto (fallback), terminar fluxo
          if (audioResult.success && !audioResult.sentAsAudio) {
            traceLogger.setGenerationData({
              model: aiResponse.model || "unknown",
              tokensInput: aiResponse.usage?.prompt_tokens ?? 0,
              tokensOutput: aiResponse.usage?.completion_tokens ?? 0,
              costUsd: estimateTraceCostUsd(aiResponse),
              response: aiResponse.content || "",
            });
            traceLogger.markStage("sent");
            await flushTrace();
            logger.finishExecution("success");
            return {
              success: true,
              sentAsAudio: false,
              messagesSent: 1,
            };
          }

          // Se falhou completamente, continua fluxo normal
          logger.logNodeWarning("15.7. Handle Audio Tool Call (TTS)", {
            warning: "Audio failed, continuing with normal text flow",
          });
        }

        // Tool 4: registrar_dado_cadastral (CRM metadata)
        if (toolCall.function.name === "registrar_dado_cadastral") {
          metadataToolTriggered = true;
          logger.logNodeStart("15.75. Register Contact Metadata", {
            phone: parsedMessage.phone,
            toolCallId: toolCall.id,
          });

          const tcStartedAt = new Date();
          try {
            const args = JSON.parse(toolCall.function.arguments || "{}");
            const fieldsToSave: Record<string, string> = {};

            if (
              args?.campos &&
              typeof args.campos === "object" &&
              !Array.isArray(args.campos)
            ) {
              for (const [key, rawValue] of Object.entries(args.campos)) {
                if (typeof rawValue !== "string") continue;
                const cleaned = rawValue.trim();
                if (!cleaned) continue;
                fieldsToSave[key] = cleaned;
              }
            }

            // backward-compat: single campo+valor
            const campo = args?.campo;
            const valor = args?.valor;
            if (
              typeof campo === "string" &&
              typeof valor === "string" &&
              valor.trim().length > 0
            ) {
              fieldsToSave[campo] = valor.trim();
            }

            if (Object.keys(fieldsToSave).length > 0) {
              const metadataResult = await updateContactMetadata({
                phone: parsedMessage.phone,
                clientId: config.id,
                fields: fieldsToSave,
              });

              traceLogger.logToolCall({
                toolName: "registrar_dado_cadastral",
                toolCallId: toolCall.id,
                arguments: fieldsToSave,
                result: {
                  saved: metadataResult.saved,
                  rejected: metadataResult.rejected,
                },
                status: metadataResult.persisted ? "success" : "error",
                errorMessage: metadataResult.error ?? undefined,
                source: "agent",
                startedAt: tcStartedAt,
                completedAt: new Date(),
              });

              logger.logNodeSuccess("15.75. Register Contact Metadata", {
                attemptedFields: Object.keys(fieldsToSave),
                savedFields: Object.keys(metadataResult.saved),
                rejected: metadataResult.rejected,
                persisted: metadataResult.persisted,
                error: metadataResult.error ?? null,
              });
            } else {
              traceLogger.logToolCall({
                toolName: "registrar_dado_cadastral",
                toolCallId: toolCall.id,
                arguments: args,
                status: "rejected",
                errorMessage: "no_valid_fields",
                source: "agent",
                startedAt: tcStartedAt,
                completedAt: new Date(),
              });
              logger.logNodeWarning("15.75. Register Contact Metadata", {
                warning: "invalid_args",
                args,
              });
            }
          } catch (metadataError) {
            traceLogger.logToolCall({
              toolName: "registrar_dado_cadastral",
              toolCallId: toolCall.id,
              arguments: {},
              status: "error",
              errorMessage:
                metadataError instanceof Error
                  ? metadataError.message
                  : "unknown",
              source: "agent",
              startedAt: tcStartedAt,
              completedAt: new Date(),
            });
            logger.logNodeWarning("15.75. Register Contact Metadata", {
              warning: "metadata_save_failed",
              error:
                metadataError instanceof Error
                  ? metadataError.message
                  : "unknown_error",
            });
          }
        }

        // Tool 5: verificar_agenda (Calendar check)
        if (toolCall.function.name === "verificar_agenda") {
          const tcStart5 = new Date();
          logger.logNodeStart("15.8. Handle Calendar Check", {
            phone: parsedMessage.phone,
            toolCallId: toolCall.id,
          });

          const { handleCalendarToolCall } = await import(
            "@/nodes/handleCalendarToolCall"
          );

          const args5 = JSON.parse(toolCall.function.arguments || "{}");
          const calendarResult5 = await handleCalendarToolCall(
            "verificar_agenda",
            args5,
            config.id,
            {
              contactName: parsedMessage.name,
              contactPhone: parsedMessage.phone,
            },
          );

          traceLogger.logToolCall({
            toolName: "verificar_agenda",
            toolCallId: toolCall.id,
            arguments: args5,
            result: { resultLength: calendarResult5.length },
            status: "success",
            source: "agent",
            startedAt: tcStart5,
            completedAt: new Date(),
          });

          logger.logNodeSuccess("15.8. Handle Calendar Check", {
            resultLength: calendarResult5.length,
          });

          aiResponse.content = calendarResult5;
          aiResponse.toolCalls = undefined;
        }

        // Tool 6: criar_evento_agenda (Calendar create)
        if (toolCall.function.name === "criar_evento_agenda") {
          const tcStart6 = new Date();
          logger.logNodeStart("15.9. Handle Calendar Create Event", {
            phone: parsedMessage.phone,
            toolCallId: toolCall.id,
          });

          const { handleCalendarToolCall } = await import(
            "@/nodes/handleCalendarToolCall"
          );

          const args6 = JSON.parse(toolCall.function.arguments || "{}");
          const calendarResult6 = await handleCalendarToolCall(
            "criar_evento_agenda",
            args6,
            config.id,
            {
              contactName: parsedMessage.name,
              contactPhone: parsedMessage.phone,
            },
          );

          traceLogger.logToolCall({
            toolName: "criar_evento_agenda",
            toolCallId: toolCall.id,
            arguments: args6,
            result: { resultLength: calendarResult6.length },
            status: "success",
            source: "agent",
            startedAt: tcStart6,
            completedAt: new Date(),
          });

          logger.logNodeSuccess("15.9. Handle Calendar Create Event", {
            resultLength: calendarResult6.length,
          });

          aiResponse.content = calendarResult6;
          aiResponse.toolCalls = undefined;
        }

        // Tool 7: cancelar_evento_agenda (Calendar cancel)
        if (toolCall.function.name === "cancelar_evento_agenda") {
          const tcStart7 = new Date();
          logger.logNodeStart("15.10. Handle Calendar Cancel Event", {
            phone: parsedMessage.phone,
            toolCallId: toolCall.id,
          });

          const { handleCalendarToolCall } = await import(
            "@/nodes/handleCalendarToolCall"
          );

          const args7 = JSON.parse(toolCall.function.arguments || "{}");
          const calendarResult7 = await handleCalendarToolCall(
            "cancelar_evento_agenda",
            args7,
            config.id,
            {
              contactName: parsedMessage.name,
              contactPhone: parsedMessage.phone,
            },
          );

          traceLogger.logToolCall({
            toolName: "cancelar_evento_agenda",
            toolCallId: toolCall.id,
            arguments: args7,
            result: { resultLength: calendarResult7.length },
            status: "success",
            source: "agent",
            startedAt: tcStart7,
            completedAt: new Date(),
          });

          logger.logNodeSuccess("15.10. Handle Calendar Cancel Event", {
            resultLength: calendarResult7.length,
          });

          aiResponse.content = calendarResult7;
          aiResponse.toolCalls = undefined;
        }
      }
    }

    // After ANY tool call that doesn't naturally produce user-facing text
    // (registrar_dado_cadastral, rejected tools, empty document/audio
    // results): do a follow-up call so the user gets a real, contextual
    // answer instead of silently falling through to the generic
    // "Perfeito..." safeguard below. Root cause: the model sometimes emits
    // a function_call with no accompanying message text in the same turn —
    // this recovers the actual answer for that case, with tools disabled so
    // the follow-up is forced to produce text.
    if (
      toolCallsHandled &&
      (!aiResponse.content || aiResponse.content.trim().length === 0)
    ) {
      logger.logNodeStart("15.77. Follow-up After Tool Call With No Text", {
        phone: parsedMessage.phone,
        reason: "tool_call_no_text",
        metadataToolTriggered,
      });
      try {
        const followUp = await generateAIResponse({
          message: batchedContent,
          chatHistory: chatHistory2,
          ragContext,
          customerName: parsedMessage.name,
          contactMetadata: customer.metadata,
          config,
          greetingInstruction: continuityInfo.greetingInstruction,
          enableTools: false,
          conversationId: conversation?.id,
          phone: parsedMessage.phone,
          supportModeEnabled,
        });
        aiResponse.content = followUp.content;
        aiResponse.toolCalls = undefined;
        logger.logNodeSuccess("15.77. Follow-up After Tool Call With No Text", {
          contentLength: followUp.content?.length || 0,
        });
      } catch (followUpErr) {
        logger.logNodeWarning("15.77. Follow-up After Tool Call With No Text", {
          warning: "follow_up_failed",
          error: followUpErr instanceof Error ? followUpErr.message : "unknown",
        });
      }
    }

    if (!metadataToolTriggered) {
      try {
        const { hasLikelyContactData, scheduleExtractContactDataFallback } =
          await import("@/nodes/extractContactDataFallback");

        if (hasLikelyContactData(batchedContent)) {
          logger.logNodeStart("15.76. Contact Metadata Fallback", {
            phone: parsedMessage.phone,
            source: "fallback",
          });

          scheduleExtractContactDataFallback({
            clientId: config.id,
            phone: parsedMessage.phone,
            userMessage: batchedContent,
            agentResponse: aiResponse.content,
            existingMetadata: customer.metadata,
          });

          logger.logNodeSuccess("15.76. Contact Metadata Fallback", {
            scheduled: true,
            reason: "metadata_tool_not_called",
          });
        } else {
          logger.logNodeSuccess("15.76. Contact Metadata Fallback", {
            skipped: true,
            reason: "no_likely_contact_data",
          });
        }
      } catch (fallbackError) {
        logger.logNodeWarning("15.76. Contact Metadata Fallback", {
          warning: "fallback_schedule_failed",
          error:
            fallbackError instanceof Error
              ? fallbackError.message
              : "unknown_error",
        });
      }
    }

    traceLogger.markStage("generation_completed", {
      contentLength: aiResponse.content?.length ?? 0,
      provider: aiResponse.provider ?? null,
      model: aiResponse.model ?? null,
      // Full faithful snapshot of what was sent to the LLM (no truncation):
      // every system message, history, tool definition, settings, totals.
      // Used by /dashboard/quality/traces "Prompt" tab.
      requestPayload: aiResponse.requestPayload ?? null,
      // Chain-of-thought when provider exposes it (Anthropic/OpenAI reasoning).
      reasoning: aiResponse.reasoning ?? null,
      reasoningTokens: aiResponse.usage?.reasoning_tokens ?? null,
      finalResponse: aiResponse.content ?? "",
      finishReason: aiResponse.finished
        ? "stop"
        : aiResponse.fallbackReason ?? null,
      toolCalls:
        aiResponse.toolCalls?.map((tc) => ({
          name: tc.function.name,
          arguments: tc.function.arguments,
        })) ?? [],
      // Follow-up AI calls made after tool results (RAG, document search, etc.).
      // Each entry contains: tool used, its result summary, the new prompt snapshot,
      // any reasoning the model produced, and the final response text.
      followUpSteps: followUpSteps.length > 0 ? followUpSteps : undefined,
    });
    traceLogger.setGenerationData({
      model: aiResponse.model || "unknown",
      tokensInput: aiResponse.usage?.prompt_tokens ?? 0,
      tokensOutput: aiResponse.usage?.completion_tokens ?? 0,
      costUsd: estimateTraceCostUsd(aiResponse),
      response: aiResponse.content || "",
    });

    if (!aiResponse.content || aiResponse.content.trim().length === 0) {
      const firstName = (parsedMessage.name || "").trim().split(/\s+/)[0] || "";
      const fallbackPrefix = firstName
        ? `Perfeito, ${firstName}.`
        : "Perfeito.";
      aiResponse.wasFallback = true;
      aiResponse.fallbackReason = "empty_ai_content";
      aiResponse.content =
        `${fallbackPrefix} Posso te ajudar com informacoes sobre os servicos, ` +
        "horarios e atendimento da empresa. Se quiser, eu tambem posso te encaminhar para um atendente humano.";

      traceLogger.setGenerationData({
        model: aiResponse.model || "unknown",
        tokensInput: aiResponse.usage?.prompt_tokens ?? 0,
        tokensOutput: aiResponse.usage?.completion_tokens ?? 0,
        costUsd: estimateTraceCostUsd(aiResponse),
        response: aiResponse.content,
      });

      logger.logNodeWarning("15.99. Empty AI Content Safeguard", {
        warning: "empty_content_after_generation",
        toolCallCount: aiResponse.toolCalls?.length || 0,
        metadataToolTriggered,
        fallbackInjected: true,
      });
    }

    // NODE 13: Format Response (configurável)
    logger.logNodeStart("13. Format Response", {
      contentLength: aiResponse.content.length,
    });
    let formattedMessages: string[];

    if (config.settings.messageSplitEnabled) {
      formattedMessages = formatResponse(aiResponse.content);
      logger.logNodeSuccess("13. Format Response", {
        messageCount: formattedMessages.length,
        messages: formattedMessages.map(
          (msg, idx) => `[${idx + 1}]: ${msg.substring(0, 100)}...`,
        ),
      });
    } else {
      formattedMessages = [aiResponse.content];
      logger.logNodeSuccess("13. Format Response", {
        messageCount: 1,
        messages: [`[1]: ${aiResponse.content.substring(0, 100)}...`],
      });
    }

    if (formattedMessages.length === 0) {
      const contentFallback = aiResponse.content?.trim() || "";
      if (contentFallback.length > 0) {
        formattedMessages = [contentFallback];
        logger.logNodeWarning("13. Format Response", {
          warning: "format_returned_empty_array",
          fallbackInjected: true,
          fallbackLength: contentFallback.length,
        });
      } else {
        traceLogger.setError("empty_formatted_messages");
        logger.finishExecution("error");
        return { success: false, error: "empty_formatted_messages" };
      }
    }

    // NODE 14: Send and Save WhatsApp Messages (intercalado para evitar race condition)
    // ✅ FIX: Envia uma mensagem → salva imediatamente → delay → próxima
    // Isso garante que mensagens fiquem disponíveis no histórico quase instantaneamente
    logger.logNodeStart("14. Send and Save WhatsApp Messages", {
      phone: parsedMessage.phone,
      messageCount: formattedMessages.length,
    });

    const messageIds: string[] = [];
    const messageDelayMs = config.settings.messageDelayMs ?? 2000;

    console.log(
      `📤 [chatbotFlow] Sending and saving ${formattedMessages.length} messages`,
    );

    for (let i = 0; i < formattedMessages.length; i++) {
      const messageContent = formattedMessages[i];

      if (!messageContent || messageContent.trim().length === 0) {
        console.warn(
          `⚠️ [chatbotFlow] Skipping empty message ${i + 1}/${
            formattedMessages.length
          }`,
        );
        continue;
      }

      try {
        // ✅ STEP 1: Send message to WhatsApp API
        console.log(
          `📤 [chatbotFlow] Sending message ${i + 1}/${
            formattedMessages.length
          }:`,
          {
            contentLength: messageContent.length,
            contentPreview: messageContent.substring(0, 50) + "...",
            phone: parsedMessage.phone,
          },
        );

        const { sendTextMessage } = await import("@/lib/meta");
        const { messageId: wamid } = await sendTextMessage(
          parsedMessage.phone,
          messageContent,
          config,
        );

        messageIds.push(wamid);

        console.log(
          `✅ [chatbotFlow] Message ${i + 1}/${
            formattedMessages.length
          } sent, wamid: ${wamid}`,
        );

        // ✅ STEP 2: Save to database IMMEDIATELY (before delay)
        // This makes the message available to next batch's chat history instantly
        console.log(
          `💾 [chatbotFlow] Saving message ${i + 1}/${
            formattedMessages.length
          } to database...`,
        );

        await saveChatMessage({
          phone: parsedMessage.phone,
          message: messageContent,
          type: "ai",
          clientId: config.id,
          wamid,
          status: "sent", // Already sent to WhatsApp API
        });

        try {
          await updateCRMCardStatus({
            clientId: config.id,
            phone: parsedMessage.phone,
            event: "message_sent",
            conversationStatus: crmConversationStatus,
            metadata: {
              messageDirection: "outgoing",
              sentBy: "bot",
              messageId: wamid,
            },
          });
        } catch (crmError) {
          console.warn(
            "[chatbotFlow] CRM status update error for message_sent:",
            crmError,
          );
        }

        console.log(
          `✅ [chatbotFlow] Message ${i + 1}/${
            formattedMessages.length
          } saved with wamid: ${wamid}`,
        );

        // ✅ STEP 3: Delay before next message (only if not last message)
        if (i < formattedMessages.length - 1) {
          console.log(
            `⏱️ [chatbotFlow] Waiting ${messageDelayMs}ms before next message...`,
          );
          await new Promise((resolve) => setTimeout(resolve, messageDelayMs));
        }
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        console.error(
          `❌ [chatbotFlow] Failed to send/save message ${i + 1}/${
            formattedMessages.length
          }:`,
          errorMsg,
        );
        // Continue with next message - don't fail entire flow
      }
    }

    if (messageIds.length === 0) {
      traceLogger.setError("no_messages_sent");
      logger.logNodeError(
        "14. Send and Save WhatsApp Messages",
        new Error("all_send_attempts_failed"),
      );
      await flushTrace();
      logger.finishExecution("error");
      return { success: false, error: "no_messages_sent" };
    }

    logger.logNodeSuccess("14. Send and Save WhatsApp Messages", {
      sentAndSaved: messageIds.length,
    });

    traceLogger.markStage("sent");
    traceLogger.markStage("evaluation_enqueued", {
      scheduled: true,
      hasRag: !!ragTraceData,
    });
    const traceId = await flushTrace();

    if (shouldCaptureSupportCase) {
      try {
        const supportClassification = classifySupportCase({
          userMessage: batchedContent,
          agentResponse: aiResponse.content,
          intent: intentInfo.intent,
          flowMetadata: {
            node_states_loaded: true,
            ai_provider: aiResponse.provider ?? "unknown",
            ai_model: aiResponse.model ?? "unknown",
          },
        });

        await upsertSupportCase({
          client_id: config.id,
          trace_id: traceId ?? null,
          conversation_id: conversation?.id ?? null,
          phone: parsedMessage.phone,
          user_message: batchedContent,
          agent_response: aiResponse.content,
          detected_intent: intentInfo.intent,
          severity: supportClassification.severity,
          root_cause_type: supportClassification.rootCause,
          confidence: supportClassification.confidence,
          recommended_action: supportClassification.recommendedAction,
          metadata: {
            source: "chatbot_flow_detection",
            support_mode_enabled: true,
            trace_linked: Boolean(traceId),
          },
        });
      } catch (supportCaseError) {
        console.warn(
          "[chatbotFlow] Failed to persist support case:",
          supportCaseError,
        );
      }
    }

    if (traceId) {
      enqueueEvaluation({
        traceId,
        clientId: config.id,
        phone: parsedMessage.phone,
        userMessage: batchedContent,
        agentResponse: aiResponse.content,
        retrievedChunks:
          ragTraceData?.chunkIds.map((chunkId, index) => ({
            id: chunkId,
            similarity: ragTraceData?.similarityScores[index] ?? 0,
            content: "",
          })) ?? [],
      });
    }

    logger.finishExecution("success");
    return { success: true, messagesSent: messageIds.length };
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Unknown error occurred";

    traceLogger.setError(errorMessage);

    logger.finishExecution("error");

    return {
      success: false,
      error: errorMessage,
    };
  } finally {
    await flushTrace();
  }
};
