export type ConversationStatus =
  | "bot"
  | "humano"
  | "transferido"
  | "fluxo_inicial";

export type MessageType =
  | "text"
  | "audio"
  | "image"
  | "document"
  | "video"
  | "interactive"
  | "sticker"
  | "reaction";

export type StoredMediaType =
  | "image"
  | "audio"
  | "document"
  | "video"
  | "sticker";

/**
 * 😊 Reaction data for messages (WhatsApp-style reactions)
 */
export interface ReactionData {
  emoji: string;
  reactedBy: string; // phone number of reactor
  reactedAt: string; // ISO timestamp
}

export type MessageDirection = "incoming" | "outgoing";

export type MessageStatus =
  | "pending" // Waiting to be sent (WhatsApp status tracking)
  | "sending" // Currently being sent
  | "sent" // Received by WhatsApp servers (WhatsApp status tracking)
  | "delivered" // Delivered to user's device (WhatsApp status tracking)
  | "read" // Read by user (WhatsApp status tracking)
  | "failed" // Failed to send (WhatsApp status tracking)
  | "queued"; // Queued for processing

export type NotificationCategory =
  | "critical"
  | "important"
  | "normal"
  | "low"
  | "marketing";

export interface NotificationCategoryPreference {
  enabled: boolean;
  sound: boolean;
  vibration: boolean;
}

export interface NotificationPreferences {
  critical: NotificationCategoryPreference;
  important: NotificationCategoryPreference;
  normal: NotificationCategoryPreference;
  low: NotificationCategoryPreference;
  marketing: NotificationCategoryPreference;
}

export interface NotificationConfig {
  category: NotificationCategory;
  title: string;
  body: string;
  data?: Record<string, string>;
  imageUrl?: string;
  actionButtons?: Array<{
    id: string;
    title: string;
    action: string;
  }>;
}

export interface UserNotificationSettings {
  id: string;
  user_id: string;
  client_id: string;
  preferences: NotificationPreferences;
  dnd_enabled: boolean;
  dnd_start_time?: string | null;
  dnd_end_time?: string | null;
  dnd_days?: number[] | null;
}

export interface NotificationLog {
  id: string;
  user_id: string;
  client_id: string;
  category: NotificationCategory;
  title: string;
  body: string | null;
  data: Record<string, any>;
  status: "sent" | "delivered" | "opened" | "failed" | "skipped";
  failure_reason: string | null;
  sent_at: string;
  delivered_at: string | null;
  opened_at: string | null;
  created_at: string;
}

export interface PushToken {
  id: string;
  user_id: string;
  token: string;
  platform: string;
  created_at: string;
  updated_at: string;
}

export type UsageSource = "openai" | "meta" | "groq" | "whisper";

export type ExecutionStatus = "running" | "success" | "error";

/**
 * 📎 Stored media metadata for displaying real media files in conversations
 * This is stored in the database after uploading to Supabase Storage
 */
export interface StoredMediaMetadata {
  type: StoredMediaType;
  url: string;
  mimeType: string;
  filename?: string;
  size?: number;
}

export interface ExecutionLog {
  id: number;
  execution_id: string;
  node_name: string;
  input_data?: any;
  output_data?: any;
  error?: any;
  status: ExecutionStatus;
  duration_ms?: number;
  timestamp: string;
  metadata?: Record<string, any>;
  created_at: string;
}

export interface Client {
  id: string;
  name: string;
  verify_token: string;
  meta_access_token: string;
  phone_number_id: string;
  openai_api_key: string | null;
  created_at: string;
  updated_at: string;
}

export interface Conversation {
  id: string;
  client_id: string;
  phone: string;
  name: string | null;
  status: ConversationStatus;
  assigned_to: string | null;
  last_message: string | null;
  last_update: string;
  last_read_at?: string | null;
  created_at: string;
}

export interface Message {
  id: string;
  client_id: string;
  conversation_id: string;
  phone: string;
  name: string | null;
  content: string;
  type: MessageType;
  direction: MessageDirection;
  status: MessageStatus;
  timestamp: string;
  metadata: Record<string, unknown> | null;
  transcription?: string | null; // TTS: Text transcription for audio messages
  audio_duration_seconds?: number | null; // TTS: Duration of audio in seconds
}

export interface UsageLog {
  id: string;
  client_id: string;
  source: UsageSource;
  tokens_used: number;
  messages_sent: number;
  cost_usd: number;
  metadata: Record<string, unknown> | null;
  created_at: string;
}

export interface ConversationWithCount extends Conversation {
  message_count: number;
  unread_count?: number;
}

export interface UsageSummary {
  source: UsageSource;
  total_tokens: number;
  total_messages: number;
  total_cost: number;
}

export interface DashboardMetrics {
  total_conversations: number;
  active_conversations: number;
  waiting_human: number;
  messages_today: number;
  total_cost_month: number;
}

// Analytics Types
export interface DailyUsage {
  date: string;
  source: UsageSource;
  total_tokens: number;
  total_cost: number;
  request_count: number;
}

export interface WeeklyUsage {
  week_start: string;
  week_number: number;
  total_tokens: number;
  openai_tokens: number;
  groq_tokens: number;
  total_cost: number;
}

export interface MonthlyUsageByModel {
  source: UsageSource;
  model: string;
  total_tokens: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_cost: number;
  request_count: number;
}

export interface ConversationUsage {
  phone: string;
  conversation_name: string;
  total_tokens: number;
  total_cost: number;
  request_count: number;
  openai_tokens: number;
  groq_tokens: number;
}

export interface AnalyticsSummary {
  unique_conversations: number;
  total_tokens: number;
  total_cost: number;
  total_requests: number;
  openai_tokens: number;
  groq_tokens: number;
  openai_cost: number;
  groq_cost: number;
}

export interface AnalyticsData {
  daily?: DailyUsage[];
  weekly?: WeeklyUsage[];
  monthly?: MonthlyUsageByModel[];
  byConversation?: ConversationUsage[];
  summary?: AnalyticsSummary;
}

export interface SendMessageRequest {
  phone: string;
  content: string;
  client_id: string;
}

export interface TransferHumanRequest {
  phone: string;
  client_id: string;
  assigned_to?: string;
}

export interface WhatsAppContact {
  profile: {
    name: string;
  };
  wa_id: string;
}

export interface WhatsAppTextMessage {
  from: string;
  id: string;
  timestamp: string;
  type: "text";
  text: {
    body: string;
  };
}

export interface WhatsAppAudioMessage {
  from: string;
  id: string;
  timestamp: string;
  type: "audio";
  audio: {
    id: string;
    mime_type: string;
  };
}

export interface WhatsAppImageMessage {
  from: string;
  id: string;
  timestamp: string;
  type: "image";
  image: {
    id: string;
    mime_type: string;
    sha256: string;
    caption?: string;
  };
}

export interface WhatsAppDocumentMessage {
  from: string;
  id: string;
  timestamp: string;
  type: "document";
  document: {
    id: string;
    mime_type: string;
    sha256: string;
    filename?: string;
    caption?: string;
  };
}

export type WhatsAppMessage =
  | WhatsAppTextMessage
  | WhatsAppAudioMessage
  | WhatsAppImageMessage
  | WhatsAppDocumentMessage;

export interface WhatsAppWebhookValue {
  messaging_product: string;
  metadata: {
    display_phone_number: string;
    phone_number_id: string;
  };
  contacts?: WhatsAppContact[];
  messages?: WhatsAppMessage[];
  statuses?: Array<{
    id: string;
    status: string;
    timestamp: string;
    recipient_id: string;
  }>;
}

export interface WhatsAppWebhookChange {
  value: WhatsAppWebhookValue;
  field: string;
}

export interface WhatsAppWebhookEntry {
  id: string;
  changes: WhatsAppWebhookChange[];
}

export interface WhatsAppWebhookPayload {
  object: string;
  entry: WhatsAppWebhookEntry[];
}

// 🎯 Referral data from Meta Ads (Click-to-WhatsApp)
export interface ReferralData {
  source_url?: string;
  source_type?: string;
  source_id?: string;
  headline?: string;
  body?: string;
  media_type?: string;
  ctwa_clid?: string; // Click-to-WhatsApp click ID
  ad_id?: string;
  ad_name?: string;
  adset_id?: string;
  adset_name?: string;
  campaign_id?: string;
  campaign_name?: string;
}

export interface ParsedMessage {
  phone: string;
  name: string;
  type: MessageType;
  content: string;
  timestamp: string;
  messageId: string;
  metadata?: MediaMetadata;
  // Interactive message fields
  interactiveType?: "button_reply" | "list_reply";
  interactiveResponseId?: string;
  interactiveResponseTitle?: string;
  // 🎯 Referral from Meta Ads
  referral?: ReferralData;
  // 😊 Reaction fields (WhatsApp reactions)
  reactionEmoji?: string;
  reactionMessageId?: string; // wamid of the message being reacted to
  // ↪️ Forwarded by the sender (Meta context.forwarded / frequently_forwarded)
  forwarded?: boolean;
}

export interface MediaMetadata {
  url?: string;
  mimeType: string;
  sha256?: string;
  fileSize?: number;
  id: string;
  filename?: string;
}

/**
 * Snapshot exato do que foi enviado para o LLM.
 * Capturado imediatamente antes de `generateText` em direct-ai-client.ts.
 * Usado pela aba "Prompt" em /dashboard/quality/traces para reproducao fiel.
 */
export interface AIRequestPayload {
  messages: Array<{
    role: string;
    content: string;
    charCount: number;
  }>;
  tools: Array<{
    name: string;
    description: string;
    descriptionCharCount: number;
  }>;
  settings: {
    temperature?: number;
    maxTokens?: number;
    topP?: number;
    frequencyPenalty?: number;
    presencePenalty?: number;
    reasoningEffort?: string;
  };
  totals: {
    messageCount: number;
    systemMessageCount: number;
    historyMessageCount: number;
    toolCount: number;
    promptCharCount: number;
    toolsCharCount: number;
    estimatedInputTokens: number;
  };
}

export interface AIResponse {
  content: string;
  toolCalls?: ToolCall[];
  finished: boolean;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cached_tokens?: number;
    reasoning_tokens?: number;
  };
  model?: string;
  provider?: "openai" | "groq" | "anthropic" | "google";
  requestId?: string;
  wasCached?: boolean;
  wasFallback?: boolean;
  fallbackReason?: string;
  primaryAttemptedProvider?: "openai" | "groq" | "anthropic" | "google";
  primaryAttemptedModel?: string;
  fallbackUsedProvider?: "openai" | "groq" | "anthropic" | "google";
  fallbackUsedModel?: string;
  /** Snapshot exato enviado ao LLM (apenas quando capture habilitado). */
  requestPayload?: AIRequestPayload;
  /** Chain-of-thought bruto, quando o provider expoe (Anthropic extended thinking, OpenAI reasoning models). */
  reasoning?: string;
}

export interface ToolCall {
  id: string;
  type: string;
  function: {
    name: string;
    arguments: string;
  };
}

export type ReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh";

export interface AgentPromptSections {
  identity?: string;
  business_context?: string;
  response_rules?: string;
  boundaries?: string;
  escalation_policy?: string;
  examples?: string;
  custom_instructions?: string;
}

/**
 * 🔐 Configuração Multi-Tenant de Cliente (com Vault)
 *
 * Esta interface representa a configuração completa de um cliente (tenant)
 * incluindo secrets descriptografados do Supabase Vault.
 */
export interface ClientConfig {
  // Identificação
  id: string;
  name: string;
  slug: string;
  status: "active" | "suspended" | "trial" | "cancelled";

  // 🔐 API key strategy (platform-only default)
  aiKeysMode?: "platform_only" | "byok_allowed";

  // 🤖 Provider principal do agente (NOVO)
  primaryProvider: "openai" | "groq";

  // API Keys (descriptografadas do Vault)
  apiKeys: {
    metaAccessToken: string;
    metaVerifyToken: string;
    metaAppSecret: string | null; // SECURITY FIX (VULN-012): App Secret for HMAC validation
    metaPhoneNumberId: string;
    openaiApiKey: string;
    groqApiKey: string;
  };

  // Prompts Customizados
  prompts: {
    systemPrompt: string;
    formatterPrompt?: string;
  };

  // Modelos de IA
  models: {
    openaiModel: string;
    groqModel: string;
  };

  // Configurações de Comportamento
  settings: {
    batchingDelaySeconds: number;
    maxTokens: number;
    maxInputTokens: number;
    maxHistoryTokens: number;
    maxKnowledgeTokens: number;
    reasoningEffort: ReasoningEffort;
    temperature: number;
    enableRAG: boolean;
    /** on_demand: RAG exposed as the buscar_conhecimento tool. always_inject: RAG context injected into every message. */
    ragMode: "on_demand" | "always_inject";
    /** @deprecated No longer gates tool exposure — each tool has its own enable* flag below. Kept for backward compat only. */
    enableTools: boolean;
    enableHumanHandoff: boolean;
    enableDocumentSearch: boolean;
    enableAudioResponse: boolean;
    enableContactRegistration: boolean;
    enableCalendarTools: boolean;
    messageSplitEnabled: boolean;
    maxChatHistory: number;
    messageDelayMs: number; // Delay between split messages (in milliseconds)
    tts_enabled?: boolean;
    tts_provider?: string;
    tts_model?: string; // 'tts-1' (fast) or 'tts-1-hd' (quality)
    tts_voice?: string;
    tts_speed?: number;
    tts_auto_offer?: boolean;
  };

  // Notificações
  notificationEmail?: string;

  // 📅 Calendar Integration (Google/Microsoft OAuth)
  calendar?: {
    botEnabled: boolean; // master toggle: bot uses calendar tools at all
    google: { enabled: boolean; userEmail?: string };
    microsoft: { enabled: boolean; userEmail?: string };
  };

  // 🤖 Agent V2 — Motor de Políticas Global (opt-in por cliente)
  agentV2?: {
    enabled: boolean;
    // Sprint 1 — Tool Gating
    requireSlotsForCalendar: boolean;
    calendarRequiredSlots: string[]; // ex: ["como_conheceu", "objetivo", "email", "cpf"]
    // Sprint 2 — State Persistence
    statePersistenceEnabled: boolean;
  };

  // 🕐 Business Hours (from active agent)
  businessHours?: {
    enabled: boolean;
    timezone: string;
    schedule: DaySchedule[];
    offMessage: string | null;
  };

  // Active Agent (NEW - Multi-Agent System)
  activeAgentId?: string | null;
  activeAgent?: Agent; // Full agent object when loaded via getClientConfig
}

/**
 * 🤖 Agent Configuration (Multi-Agent System)
 *
 * Represents an AI agent with structured configuration that gets
 * compiled into a system prompt. Supports multiple agents per client
 * with features like A/B testing, scheduling, and version history.
 */
export interface Agent {
  // Identification
  id: string;
  client_id: string;
  name: string;
  slug: string;
  avatar_emoji: string;
  description: string | null;

  // Status
  is_active: boolean;
  is_archived: boolean;

  // === COMO RESPONDER (Tone & Style) ===
  response_tone: "formal" | "friendly" | "professional" | "casual";
  response_style: "helpful" | "direct" | "educational" | "consultative";
  language: string;
  use_emojis: boolean;
  max_response_length: "short" | "medium" | "long";

  // === O QUE FAZER (Behavior) ===
  role_description: string | null;
  primary_goal: string | null;
  prompt_sections?: AgentPromptSections | null;
  forbidden_topics: string[] | null;
  always_mention: string[] | null;
  greeting_message: string | null;
  fallback_message: string | null;

  // === FERRAMENTAS (Tools) ===
  // Each tool is independently toggleable — there is no single master switch.
  enable_human_handoff: boolean;
  enable_document_search: boolean;
  enable_audio_response: boolean;
  enable_contact_registration: boolean; // registrar_dado_cadastral
  enable_calendar_tools: boolean; // verificar/criar/alterar/cancelar_evento_agenda (also requires calendar connected)
  /** @deprecated No longer gates tool exposure. Kept in the schema/type for backward compat only. */
  enable_tools: boolean;

  // === INTEGRACOES (RAG) ===
  enable_rag: boolean;
  /** on_demand: exposed as buscar_conhecimento tool. always_inject: fetched and injected into every message. */
  rag_mode: "on_demand" | "always_inject";
  rag_threshold: number;
  rag_max_results: number;

  // === MODELO IA (AI Model) ===
  primary_provider: "groq" | "openai";
  openai_model: string;
  groq_model: string;
  temperature: number;
  max_tokens: number;
  reasoning_effort?: ReasoningEffort;

  // === MEMÓRIA & CONTEXTO ===
  max_chat_history: number; // Quantas mensagens manter no contexto
  max_input_tokens?: number;
  max_history_tokens?: number;
  max_knowledge_tokens?: number;

  // === TIMING & BATCHING ===
  batching_delay_seconds: number; // Tempo para agrupar mensagens (debounce)
  message_delay_ms: number; // Delay entre mensagens divididas
  message_split_enabled: boolean; // Dividir mensagens longas

  // === HORÁRIO DE FUNCIONAMENTO ===
  business_hours_enabled: boolean;
  business_hours_timezone: string;
  business_hours_schedule: DaySchedule[];
  business_hours_off_message: string | null;

  // === PROMPT COMPILADO (Generated) ===
  compiled_system_prompt: string | null;
  compiled_formatter_prompt: string | null;

  // === QA (Bateria de perguntas reutilizável) ===
  qa_questions?: AgentQAQuestion[];

  // Timestamps
  created_at: string;
  updated_at: string;
}

/**
 * A single reusable QA question saved on the agent's battery.
 */
export interface AgentQAQuestion {
  id: string;
  text: string;
}

/**
 * Result of running one QA question against the agent.
 * Mirrors what /api/agents/[id]/test returns, condensed for the report.
 */
export interface AgentQAResultItem {
  id: string;
  question: string;
  response: string | null;
  error: string | null;
  latencyMs: number | null;
  model: string | null;
  provider: string | null;
  toolCallNames: string[];
  ragChunkCount: number;
  historySource: string | null;
}

/**
 * AI verdict for a single question in a QA report.
 */
export interface AgentQAQuestionReview {
  /** Matches AgentQAResultItem.id. */
  id: string;
  verdict: "good" | "partial" | "bad";
  score: number; // 0-100
  issue: string; // what's wrong / what's good (pt-BR)
}

/**
 * AI evaluation of a QA report. Suggestions mirror the prompt-evaluator shape
 * (PromptSuggestion) so they can be applied back into the editor fields.
 */
export interface AgentQAEvaluation {
  overallScore: number;
  overallAssessment: string;
  questionReviews: AgentQAQuestionReview[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  suggestions: any[]; // PromptSuggestion[] (from src/lib/prompt-evaluator.ts)
  evaluatorProvider: string;
  evaluatorModel: string;
  usage: { tokensInput: number; tokensOutput: number };
  durationMs: number;
}

/**
 * A saved QA run: the battery of questions and how the agent answered each.
 */
export interface AgentQAReport {
  id: string;
  client_id: string;
  agent_id: string;
  label: string | null;
  agent_snapshot: Partial<Agent>;
  provider: string | null;
  model_used: string | null;
  results: AgentQAResultItem[];
  question_count: number;
  total_latency_ms: number | null;
  evaluation: AgentQAEvaluation | null;
  evaluator_model: string | null;
  evaluated_at: string | null;
  created_by: string | null;
  created_at: string;
}

export interface DaySchedule {
  day: number; // 0=Dom, 1=Seg, 2=Ter, 3=Qua, 4=Qui, 5=Sex, 6=Sab
  active: boolean;
  start: string; // "HH:MM" ex: "09:00"
  end: string; // "HH:MM" ex: "18:00"
}

/**
 * Agent Version (Version History)
 */
export interface AgentVersion {
  id: string;
  agent_id: string;
  version_number: number;
  snapshot: Agent;
  change_description: string | null;
  created_by: string | null;
  created_at: string;
}

/**
 * Agent Schedule Rule
 */
export interface AgentScheduleRule {
  agent_id: string;
  days: number[]; // 0-6 (Sunday-Saturday)
  start: string; // "HH:MM"
  end: string; // "HH:MM"
}

/**
 * Agent Schedule Configuration
 */
export interface AgentSchedule {
  id: string;
  client_id: string;
  is_enabled: boolean;
  timezone: string;
  rules: AgentScheduleRule[];
  default_agent_id: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Agent A/B Testing Experiment
 */
export interface AgentExperiment {
  id: string;
  client_id: string;
  name: string;
  is_active: boolean;
  agent_a_id: string;
  agent_b_id: string;
  traffic_split: number; // 0-100 (percentage for agent A)
  total_conversations: number;
  agent_a_conversations: number;
  agent_b_conversations: number;
  started_at: string | null;
  ended_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Experiment Assignment (Sticky phone-to-agent)
 */
export interface ExperimentAssignment {
  id: string;
  experiment_id: string;
  conversation_id: string | null;
  assigned_agent_id: string;
  phone: string;
  created_at: string;
}

export interface CustomerRecord {
  id: string;
  client_id: string;
  phone: string;
  name: string;
  status: ConversationStatus;
  created_at: string;
  updated_at: string;
  metadata?: ContactMetadata;
}

export interface ContactMetadata {
  nome?: string;
  nome_completo?: string;
  data_nascimento?: string;
  cpf?: string;
  rg?: string;
  cep?: string;
  endereco?: string;
  bairro?: string;
  cidade?: string;
  estado?: string;
  telefone_alternativo?: string;
  profissao?: string;
  email?: string;
  como_conheceu?: string;
  indicado_por?: string;
  objetivo?: string;
  experiencia?: string;
  experiencia_yoga?: string;
  periodo_preferido?: string;
  dia_preferido?: string;
  /** Quando false, o bot é pausado e nenhuma mensagem é persistida para o contato. */
  save_history?: boolean;
  [key: string]: string | number | boolean | null | undefined;
}

export interface ChatMessage {
  role: "user" | "assistant" | "system";
  content: string;
  timestamp?: string;
}

/**
 * Contact import result interface
 */
export interface ContactImportResult {
  total: number;
  imported: number;
  skipped: number;
  errors: Array<{
    row: number;
    phone: string;
    error: string;
  }>;
  warnings?: Array<{
    row: number;
    phone: string;
    warning: string;
  }>;
  cardsCreated?: number;
  cardsMoved?: number;
  cardErrors?: number;
}

/**
 * Supabase Database Types
 *
 * NOTA: Para types completos, gerar com:
 * npx supabase gen types typescript --project-id <project-id> > src/lib/database.types.ts
 *
 * Por enquanto, usamos tipo genérico
 */
/**
 * 🔐 Phase 4: Admin Dashboard Types
 */
export type UserRole = "admin" | "client_admin" | "user";

export type InviteStatus = "pending" | "accepted" | "expired" | "revoked";

export interface UserProfile {
  id: string;
  client_id: string;
  email: string;
  full_name: string | null;
  role: UserRole;
  permissions: Record<string, any>;
  is_active: boolean;
  phone: string | null;
  created_at: string;
  updated_at: string;
}

export interface UserInvite {
  id: string;
  client_id: string;
  invited_by_user_id: string;
  email: string;
  role: Exclude<UserRole, "admin">; // Cannot invite as admin
  invite_token: string;
  status: InviteStatus;
  expires_at: string;
  accepted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface UserProfileWithInviter extends UserProfile {
  client_name?: string;
  invited_by?: {
    id: string;
    email: string;
    full_name: string | null;
  };
}

export interface CreateUserRequest {
  email: string;
  password: string; // Senha inicial definida pelo admin
  full_name?: string;
  role: Exclude<UserRole, "admin">;
  phone?: string;
  client_id?: string; // Opcional - apenas super admin pode definir
  permissions?: Record<string, any>;
}

export interface UpdateUserRequest {
  full_name?: string;
  role?: Exclude<UserRole, "admin">;
  phone?: string;
  permissions?: Record<string, any>;
  is_active?: boolean;
}

export interface CreateInviteRequest {
  email: string;
  role: Exclude<UserRole, "admin">;
}

export interface AcceptInviteRequest {
  token: string;
  full_name?: string;
  phone?: string;
}

/**
 * ======================================================
 * 📋 WhatsApp Template Messages Types
 * ======================================================
 */

export type TemplateCategory = "UTILITY" | "AUTHENTICATION" | "MARKETING";

export type TemplateStatus =
  | "DRAFT" // Created locally, not submitted
  | "PENDING" // Submitted to Meta, awaiting approval
  | "APPROVED" // Approved by Meta, ready to use
  | "REJECTED" // Rejected by Meta
  | "PAUSED" // Paused by Meta due to quality issues
  | "DISABLED"; // Disabled by Meta

export type TemplateComponentType = "HEADER" | "BODY" | "FOOTER" | "BUTTONS";

export type TemplateHeaderFormat = "TEXT" | "IMAGE" | "VIDEO" | "DOCUMENT";

export type TemplateButtonType = "URL" | "QUICK_REPLY" | "PHONE_NUMBER";

/**
 * Template Button
 */
export interface TemplateButton {
  type: TemplateButtonType;
  text: string;
  url?: string; // For URL buttons, can include {{1}} variable
  phone_number?: string; // For PHONE_NUMBER buttons
}

/**
 * Template Component (HEADER, BODY, FOOTER, BUTTONS)
 */
export interface TemplateComponent {
  type: TemplateComponentType;
  format?: TemplateHeaderFormat; // Only for HEADER
  text?: string; // Text content (can include {{1}}, {{2}}, etc)
  example?: {
    header_text?: string[];
    body_text?: string[][]; // Array of arrays for multiple examples
  };
  buttons?: TemplateButton[]; // Only for BUTTONS type
}

/**
 * WhatsApp Message Template
 */
export interface MessageTemplate {
  id: string;
  client_id: string;
  created_by: string | null;

  // Meta API fields
  meta_template_id: string | null;
  waba_id: string;

  // Template definition
  name: string;
  category: TemplateCategory;
  language: string;
  components: TemplateComponent[];

  // Status & approval
  status: TemplateStatus;
  rejection_reason: string | null;

  // Timestamps
  created_at: string;
  updated_at: string;
}

/**
 * Template parameter for sending messages
 */
export interface TemplateParameter {
  type: "text" | "currency" | "date_time" | "image" | "document" | "video";
  text?: string;
  currency?: {
    fallback_value: string;
    code: string;
    amount_1000: number;
  };
  date_time?: {
    fallback_value: string;
  };
  image?: {
    link: string;
  };
  document?: {
    link: string;
    filename?: string;
  };
  video?: {
    link: string;
  };
}

/**
 * Component parameters when sending template
 */
export interface TemplateComponentPayload {
  type: string; // "header" | "body" | "button"
  parameters: TemplateParameter[];
  sub_type?: string; // For buttons: "url" | "quick_reply"
  index?: number; // Button index
}

/**
 * Payload for sending a template message
 */
export interface TemplateSendPayload {
  messaging_product: "whatsapp";
  recipient_type: "individual";
  to: string; // Phone number
  type: "template";
  template: {
    name: string;
    language: {
      code: string;
    };
    components?: TemplateComponentPayload[];
  };
}

/**
 * Request body for sending template
 */
export interface SendTemplateRequest {
  phone: string;
  parameters?: string[]; // Simple text parameters for body variables
  headerParameters?: TemplateParameter[]; // Complex parameters for header
  buttonParameters?: Record<number, string[]>; // URL button variables by button index
}

/**
 * Create/Update template request
 */
export interface CreateTemplateRequest {
  name: string;
  category: TemplateCategory;
  language: string;
  waba_id: string;
  components: TemplateComponent[];
}

export interface UpdateTemplateRequest {
  components?: TemplateComponent[];
  status?: TemplateStatus;
  rejection_reason?: string | null;
}

export interface Database {
  public: {
    Tables: {
      clients: {
        Row: Client;
        Insert: Omit<Client, "id" | "created_at" | "updated_at">;
        Update: Partial<Omit<Client, "id" | "created_at" | "updated_at">>;
      };
      user_profiles: {
        Row: UserProfile;
        Insert: {
          id: string;
          client_id: string;
          email: string;
          full_name?: string | null;
          role?: UserRole;
          permissions?: Record<string, any>;
          is_active?: boolean;
          phone?: string | null;
        };
        Update: {
          full_name?: string | null;
          role?: UserRole;
          permissions?: Record<string, any>;
          is_active?: boolean;
          phone?: string | null;
        };
      };
      notification_preferences: {
        Row: UserNotificationSettings;
        Insert: {
          id?: string;
          user_id: string;
          client_id: string;
          preferences?: NotificationPreferences;
          dnd_enabled?: boolean;
          dnd_start_time?: string | null;
          dnd_end_time?: string | null;
          dnd_days?: number[] | null;
        };
        Update: Partial<{
          preferences: NotificationPreferences;
          dnd_enabled: boolean;
          dnd_start_time: string | null;
          dnd_end_time: string | null;
          dnd_days: number[] | null;
        }>;
      };
      notification_logs: {
        Row: NotificationLog;
        Insert: {
          id?: string;
          user_id: string;
          client_id: string;
          category: NotificationCategory;
          title: string;
          body?: string | null;
          data?: Record<string, any>;
          status?: "sent" | "delivered" | "opened" | "failed" | "skipped";
          failure_reason?: string | null;
          sent_at?: string;
          delivered_at?: string | null;
          opened_at?: string | null;
          created_at?: string;
        };
        Update: Partial<{
          category: NotificationCategory;
          title: string;
          body: string | null;
          data: Record<string, any>;
          status: "sent" | "delivered" | "opened" | "failed" | "skipped";
          failure_reason: string | null;
          sent_at: string;
          delivered_at: string | null;
          opened_at: string | null;
        }>;
      };
      push_tokens: {
        Row: PushToken;
        Insert: {
          id?: string;
          user_id: string;
          token: string;
          platform: string;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<{
          token: string;
          platform: string;
          updated_at: string;
        }>;
      };
      user_invites: {
        Row: UserInvite;
        Insert: Omit<UserInvite, "id" | "created_at" | "updated_at">;
        Update: Partial<Pick<UserInvite, "status" | "accepted_at">>;
      };
      conversations: {
        Row: Conversation;
        Insert: Omit<Conversation, "id" | "created_at">;
        Update: Partial<Omit<Conversation, "id" | "created_at">>;
      };
      messages: {
        Row: Message;
        Insert: Omit<Message, "id">;
        Update: Partial<Omit<Message, "id">>;
      };
      clientes_whatsapp: {
        Row: CustomerRecord;
        Insert: Omit<CustomerRecord, "id" | "created_at" | "updated_at">;
        Update: Partial<
          Omit<CustomerRecord, "id" | "created_at" | "updated_at">
        >;
      };
      message_templates: {
        Row: MessageTemplate;
        Insert: Omit<MessageTemplate, "id" | "created_at" | "updated_at">;
        Update: Partial<
          Omit<MessageTemplate, "id" | "created_at" | "updated_at">
        >;
      };
      scheduled_messages: {
        Row: ScheduledMessage;
        Insert: Omit<
          ScheduledMessage,
          "id" | "created_at" | "updated_at" | "contact" | "creator"
        >;
        Update: Partial<
          Omit<ScheduledMessage, "id" | "created_at" | "contact" | "creator">
        >;
      };
      agents: {
        Row: Agent;
        Insert: Omit<Agent, "id" | "created_at" | "updated_at">;
        Update: Partial<Omit<Agent, "id" | "created_at" | "updated_at">>;
      };
      agent_versions: {
        Row: AgentVersion;
        Insert: Omit<AgentVersion, "id" | "created_at">;
        Update: Partial<Omit<AgentVersion, "id" | "created_at">>;
      };
      agent_schedules: {
        Row: AgentSchedule;
        Insert: Omit<AgentSchedule, "id" | "created_at" | "updated_at">;
        Update: Partial<
          Omit<AgentSchedule, "id" | "created_at" | "updated_at">
        >;
      };
      agent_experiments: {
        Row: AgentExperiment;
        Insert: Omit<AgentExperiment, "id" | "created_at" | "updated_at">;
        Update: Partial<
          Omit<AgentExperiment, "id" | "created_at" | "updated_at">
        >;
      };
      openai_usage_cache: {
        Row: {
          id: string;
          client_id: string;
          usage_date: string;
          model_name: string;
          api_source: string;
          api_source_label: string;
          num_model_requests: number;
          input_tokens: number;
          output_tokens: number;
          total_tokens: number;
          estimated_cost_usd: number;
          real_cost_usd: number | null;
          has_real_cost: boolean;
          fetched_at: string;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          client_id: string;
          usage_date: string;
          model_name: string;
          api_source: string;
          api_source_label: string;
          num_model_requests?: number;
          input_tokens?: number;
          output_tokens?: number;
          total_tokens?: number;
          estimated_cost_usd?: number;
          real_cost_usd?: number | null;
          has_real_cost?: boolean;
          fetched_at?: string;
        };
        Update: Partial<{
          num_model_requests: number;
          input_tokens: number;
          output_tokens: number;
          total_tokens: number;
          estimated_cost_usd: number;
          real_cost_usd: number | null;
          has_real_cost: boolean;
          fetched_at: string;
        }>;
      };
    };
    Views: {};
    Functions: {
      get_user_client_id: {
        Args: {};
        Returns: string;
      };
      get_current_user_role: {
        Args: {};
        Returns: UserRole;
      };
      user_has_role: {
        Args: { required_role: UserRole };
        Returns: boolean;
      };
      user_is_admin: {
        Args: {};
        Returns: boolean;
      };
      get_current_user_client_id: {
        Args: {};
        Returns: string;
      };
    };
  };
}

// =============================================================================
// CRM MODULE TYPES
// =============================================================================

export type AutoStatus =
  | "awaiting_attendant"
  | "awaiting_client"
  | "neutral"
  | "in_progress"
  | "resolved";

export type CRMActivityType =
  | "column_move"
  | "tag_add"
  | "tag_remove"
  | "note_add"
  | "assigned"
  | "status_change"
  | "value_change"
  | "created";

export interface CRMColumn {
  id: string;
  client_id: string;
  name: string;
  slug: string;
  color: string;
  icon: string;
  position: number;
  auto_rules: Record<string, any>;
  is_default: boolean;
  is_archived: boolean;
  created_at: string;
  updated_at: string;
}

export interface CRMCard {
  id: string;
  client_id: string;
  column_id: string;
  phone: string | number;
  position: number;
  auto_status: AutoStatus;
  auto_status_updated_at: string | null;
  assigned_to: string | null;
  assigned_at: string | null;
  estimated_value: number | null;
  currency: string;
  probability: number;
  expected_close_date: string | null;
  last_message_at: string | null;
  last_message_direction: "incoming" | "outgoing" | null;
  last_message_preview: string | null;
  moved_to_column_at: string;
  created_at: string;
  updated_at: string;

  // Joined data
  contact?: {
    name: string | null;
    avatarUrl?: string | null;
  };
  assignedUser?: {
    name: string | null;
  };
  tagIds?: string[];
}

export interface CRMTag {
  id: string;
  client_id: string;
  name: string;
  color: string;
  description: string | null;
  is_system: boolean;
  created_at: string;
  updated_at: string;
}

export interface CRMCardTag {
  card_id: string;
  tag_id: string;
  assigned_at: string;
  assigned_by: string | null;
}

export interface CRMNote {
  id: string;
  card_id: string;
  client_id: string;
  content: string;
  created_by: string | null;
  is_pinned: boolean;
  created_at: string;
  updated_at: string;

  // Joined data
  author?: {
    name: string | null;
  };
}

export interface CRMActivityLog {
  id: string;
  client_id: string;
  card_id: string;
  activity_type: CRMActivityType;
  description: string | null;
  old_value: Record<string, any> | null;
  new_value: Record<string, any> | null;
  performed_by: string | null;
  is_automated: boolean;
  created_at: string;

  // Joined data
  actor?: {
    name: string | null;
  };
}

export interface CRMFilters {
  search?: string;
  tagIds?: string[];
  assignedTo?: string;
  autoStatus?: AutoStatus;
  dateFrom?: string;
  dateTo?: string;
}

// =============================================================================
// SCHEDULED MESSAGES
// =============================================================================

export type ScheduledMessageStatus =
  | "pending"
  | "sent"
  | "failed"
  | "cancelled";
export type ScheduledMessageType = "text" | "template";

export interface ScheduledMessage {
  id: string;
  client_id: string;
  phone: string | number;
  card_id: string | null;
  message_type: ScheduledMessageType;
  content: string | null;
  template_id: string | null;
  template_params: Record<string, any> | null;
  scheduled_for: string;
  timezone: string;
  status: ScheduledMessageStatus;
  sent_at: string | null;
  error_message: string | null;
  wamid: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;

  // Joined data
  contact?: {
    name: string | null;
  };
  creator?: {
    name: string | null;
  };
}
