import { createHmac } from "crypto";

import {
  brazilPhoneVariants,
  callUzzops,
  decideUzzopsRoute,
  describeUzzopsFailure,
  isUzzopsMember,
  routeMessageToUzzops,
  signUzzopsRequest,
  UZZOPS_AUDIO_FAILED_TEXT,
  UZZOPS_MEDIA_FAILED_TEXT,
  UZZOPS_AUDIO_TOO_BIG_TEXT,
  UZZOPS_MAX_AUDIO_BYTES,
  audioNames,
  transcriptMarkdown,
  UZZOPS_UNAVAILABLE_TEXT,
  UZZOPS_UNSUPPORTED_MEDIA_TEXT,
  type UzzopsBridgeEnv,
  type UzzopsRequestPayload,
} from "@/lib/uzzops-bridge";
import type { ClientConfig } from "@/lib/types";

const UZZAI_CLIENT = "11111111-1111-1111-1111-111111111111";
const OTHER_CLIENT = "22222222-2222-2222-2222-222222222222";
const SECRET = "s".repeat(40);
// Member typed WITH the 9; Meta delivers the wa_id WITHOUT it.
const MEMBER_TYPED = "+55 54 99999-1234";
const MEMBER_WA_ID = "555499991234";

const env: UzzopsBridgeEnv = {
  url: "https://uzzops.example.test/api/agent/whatsapp",
  secret: SECRET,
  memberNumbers: `${MEMBER_TYPED}, 5511988887777`,
  clientId: UZZAI_CLIENT,
};

const config = {
  id: UZZAI_CLIENT,
  apiKeys: { metaAccessToken: "meta", openaiApiKey: "openai" },
} as unknown as ClientConfig;

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const makeSenders = () => ({
  sendText: jest.fn(async () => ({ messageId: "wamid.out" })),
  sendButtons: jest.fn(async () => ({ messageId: "wamid.out" })),
});

describe("brazilPhoneVariants", () => {
  it("returns the number with and without the mobile 9", () => {
    expect(brazilPhoneVariants("5554999991234")).toEqual([
      "5554999991234",
      "555499991234",
    ]);
    expect(brazilPhoneVariants("555499991234")).toEqual([
      "555499991234",
      "5554999991234",
    ]);
  });

  it("leaves non-Brazilian numbers alone", () => {
    expect(brazilPhoneVariants("+33 6 12 34 56 78")).toEqual(["33612345678"]);
  });
});

describe("gate (isUzzopsMember)", () => {
  it("matches a listed member whose wa_id comes without the 9", () => {
    expect(isUzzopsMember({ clientId: UZZAI_CLIENT, phone: MEMBER_WA_ID, env })).toBe(true);
  });

  it("is off when UZZOPS_CLIENT_ID is empty", () => {
    expect(
      isUzzopsMember({ clientId: UZZAI_CLIENT, phone: MEMBER_WA_ID, env: { ...env, clientId: "" } }),
    ).toBe(false);
  });

  it("is off when any other UZZOPS_* is empty", () => {
    const keys: Array<keyof UzzopsBridgeEnv> = ["url", "secret", "memberNumbers"];
    keys.forEach((key) => {
      expect(
        isUzzopsMember({ clientId: UZZAI_CLIENT, phone: MEMBER_WA_ID, env: { ...env, [key]: " " } }),
      ).toBe(false);
    });
  });

  it("never routes another tenant, even from a member number", () => {
    expect(isUzzopsMember({ clientId: OTHER_CLIENT, phone: MEMBER_WA_ID, env })).toBe(false);
  });

  it("ignores numbers outside the list", () => {
    expect(isUzzopsMember({ clientId: UZZAI_CLIENT, phone: "555433334444", env })).toBe(false);
  });
});

describe("decideUzzopsRoute", () => {
  const base = { clientId: UZZAI_CLIENT, phone: MEMBER_WA_ID, env };

  it("skips non-members", () => {
    expect(decideUzzopsRoute({ ...base, phone: "555433334444", type: "text", content: "oi" })).toEqual({
      action: "skip",
    });
  });

  it("sends '#bot ...' to the sales bot (option B)", () => {
    expect(decideUzzopsRoute({ ...base, type: "text", content: "  #BOT quanto custa?" })).toEqual({
      action: "sales_bot",
    });
    expect(decideUzzopsRoute({ ...base, type: "text", content: "#bot" }).action).toBe("sales_bot");
    expect(decideUzzopsRoute({ ...base, type: "text", content: "#botão" }).action).toBe("forward_text");
    expect(decideUzzopsRoute({ ...base, type: "text", content: "#bots" }).action).toBe("forward_text");
  });

  it("forwards text, button taps and audio", () => {
    expect(decideUzzopsRoute({ ...base, type: "text", content: " o que tenho hoje? " })).toEqual({
      action: "forward_text",
      message: "o que tenho hoje?",
    });
    expect(
      decideUzzopsRoute({
        ...base,
        type: "interactive",
        interactiveType: "button_reply",
        interactiveResponseId: "ok:abc",
      }),
    ).toEqual({ action: "forward_button", buttonId: "ok:abc" });
    expect(decideUzzopsRoute({ ...base, type: "audio", mediaId: "media-1" })).toEqual({
      action: "forward_audio",
      mediaId: "media-1",
    });
  });

  it("forwards photos and documents (for the Hermes), with type, name and caption", () => {
    expect(decideUzzopsRoute({ ...base, type: "image", mediaId: "m1", mimeType: "image/jpeg", content: " Hermes, executa #pr " })).toEqual({
      action: "forward_media",
      mediaId: "m1",
      mimeType: "image/jpeg",
      filename: null,
      caption: "Hermes, executa #pr",
    });
    expect(
      decideUzzopsRoute({ ...base, type: "document", mediaId: "m2", mimeType: "application/pdf", filename: "Ajustes Otávio.pdf" }),
    ).toMatchObject({ action: "forward_media", filename: "Ajustes Otávio.pdf", caption: "" });
  });

  it("answers video/sticker with the unsupported notice and ignores reactions", () => {
    expect(decideUzzopsRoute({ ...base, type: "video", mediaId: "m" }).action).toBe("unsupported_media");
    expect(decideUzzopsRoute({ ...base, type: "sticker", mediaId: "m" }).action).toBe("unsupported_media");
    expect(decideUzzopsRoute({ ...base, type: "image" }).action).toBe("unsupported_media"); // no media id
    expect(decideUzzopsRoute({ ...base, type: "reaction" }).action).toBe("ignore");
  });

  it("a file Meta can't type (forwarded from another chat) gets the resend-as-document tip (10/12/2026)", () => {
    // Meta sends type "unsupported" for messages it can't deliver as a known type.
    const unknownType = "unsupported" as unknown as Parameters<typeof decideUzzopsRoute>[0]["type"];
    expect(decideUzzopsRoute({ ...base, type: unknownType }).action).toBe("unsupported_media");
    expect(UZZOPS_UNSUPPORTED_MEDIA_TEXT).toContain("como documento");
    expect(UZZOPS_UNSUPPORTED_MEDIA_TEXT).not.toContain("Por enquanto o Copiloto entende texto e áudio");
  });
});

describe("signed request (callUzzops)", () => {
  const payload: UzzopsRequestPayload = {
    from: MEMBER_WA_ID,
    message: "o que tenho hoje?",
    button_id: null,
    message_id: "wamid.XXX",
    kind: "text",
  };

  it("signs `${ts}.${rawBody}` exactly as the UzzOPS contract example", async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ type: "noop" }));
    await callUzzops({ payload, env, fetchImpl, now: () => 1_763_300_000_000 });

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    const expected = createHmac("sha256", SECRET)
      .update(`${headers["x-uzzapp-ts"]}.${init.body as string}`)
      .digest("hex");

    expect(url).toBe(env.url);
    expect(init.method).toBe("POST");
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["x-uzzapp-ts"]).toBe("1763300000000");
    expect(headers["x-uzzapp-signature"]).toBe(expected);
    expect(headers["x-uzzapp-signature"]).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(init.body as string)).toEqual(payload);
    expect(signUzzopsRequest(SECRET, "1", "{}")).not.toBe(signUzzopsRequest("x".repeat(40), "1", "{}"));
  });

  it("ignores spaces and newlines around the secret and the URL, like UzzOPS (23/11 incident)", async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ type: "noop" }));
    await callUzzops({
      payload,
      env: { ...env, secret: `  ${SECRET}\n`, url: ` ${env.url}\n` },
      fetchImpl,
      now: () => 1_763_300_000_000,
    });

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(url).toBe(env.url);
    expect(headers["x-uzzapp-signature"]).toBe(
      createHmac("sha256", SECRET).update(`1763300000000.${init.body as string}`).digest("hex"),
    );
  });

  it.each([400, 401, 404])("treats HTTP %i as a configuration error and keeps UzzOPS's reason", async (status) => {
    const fetchImpl = jest.fn(async () => jsonResponse({ error: "assinatura inválida" }, status));
    await expect(callUzzops({ payload, env, fetchImpl })).resolves.toEqual({
      outcome: "config_error",
      status,
      detail: "assinatura inválida",
    });
  });

  it("describes failures in one line for the execution log", () => {
    expect(
      describeUzzopsFailure({ ok: false, outcome: "config_error", status: 401, detail: "assinatura inválida" }),
    ).toBe("uzzops_config_error 401: assinatura inválida");
    expect(describeUzzopsFailure({ ok: false, outcome: "unavailable" })).toBe("uzzops_unavailable");
  });

  it("treats other HTTP errors and malformed replies as unavailable", async () => {
    await expect(
      callUzzops({ payload, env, fetchImpl: jest.fn(async () => jsonResponse({}, 504)) }),
    ).resolves.toMatchObject({ outcome: "unavailable", reason: "http_error", status: 504 });
    await expect(
      callUzzops({ payload, env, fetchImpl: jest.fn(async () => jsonResponse({ type: "interactive", text: "x" })) }),
    ).resolves.toMatchObject({ outcome: "unavailable", reason: "invalid_reply" });
  });

  it("gives up after the timeout", async () => {
    const hangingFetch = jest.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    await expect(
      callUzzops({ payload, env, fetchImpl: hangingFetch as unknown as typeof fetch, timeoutMs: 20 }),
    ).resolves.toEqual({ outcome: "unavailable", reason: "timeout" });
  });

  it("reports network failures", async () => {
    const failingFetch = jest.fn(async () => {
      throw new Error("ECONNRESET");
    });
    await expect(
      callUzzops({ payload, env, fetchImpl: failingFetch as unknown as typeof fetch }),
    ).resolves.toEqual({ outcome: "unavailable", reason: "network" });
  });
});

describe("routeMessageToUzzops", () => {
  const route = (overrides: Partial<Parameters<typeof routeMessageToUzzops>[0]>) => {
    const senders = makeSenders();
    return {
      senders,
      run: () =>
        routeMessageToUzzops({
          decision: { action: "forward_text", message: "o que tenho hoje?" },
          phone: MEMBER_WA_ID,
          messageId: "wamid.IN",
          config,
          env,
          senders,
          ...overrides,
        }),
    };
  };

  it("delivers a text reply", async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ type: "text", text: "*Hoje:* A-012" }));
    const { senders, run } = route({ fetchImpl });
    await expect(run()).resolves.toEqual({ ok: true, outcome: "replied", replyType: "text" });
    expect(senders.sendText).toHaveBeenCalledWith(MEMBER_WA_ID, "*Hoje:* A-012", config);
    expect(senders.sendButtons).not.toHaveBeenCalled();
  });

  it("delivers the Confirmar/Cancelar card", async () => {
    const buttons = [
      { id: "ok:7d1c", title: "Confirmar" },
      { id: "no:7d1c", title: "Cancelar" },
    ];
    const fetchImpl = jest.fn(async () => jsonResponse({ type: "interactive", text: "Adiar A-012?", buttons }));
    const { senders, run } = route({ fetchImpl });
    await expect(run()).resolves.toMatchObject({ ok: true, replyType: "interactive" });
    expect(senders.sendButtons).toHaveBeenCalledWith(MEMBER_WA_ID, { body: "Adiar A-012?", buttons }, config);
  });

  it("sends nothing on noop", async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ type: "noop" }));
    const { senders, run } = route({ fetchImpl });
    await expect(run()).resolves.toEqual({ ok: true, outcome: "noop", replyType: "noop" });
    expect(senders.sendText).not.toHaveBeenCalled();
    expect(senders.sendButtons).not.toHaveBeenCalled();
  });

  it("forwards a button tap with button_id and no message", async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ type: "text", text: "Feito." }));
    const { run } = route({ fetchImpl, decision: { action: "forward_button", buttonId: "ok:7d1c" } });
    await run();
    const body = JSON.parse((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body).toEqual({
      from: MEMBER_WA_ID,
      message: null,
      button_id: "ok:7d1c",
      message_id: "wamid.IN",
      kind: "text",
    });
  });

  it("transcribes audio here and sends kind audio_transcript", async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ type: "text", text: "Nota salva." }));
    const transcribe = jest.fn(async () => "registrar nota no projeto Liga");
    const { run } = route({ fetchImpl, transcribe, decision: { action: "forward_audio", mediaId: "media-1" } });
    await expect(run()).resolves.toMatchObject({ ok: true, outcome: "replied" });
    expect(transcribe).toHaveBeenCalledWith({ mediaId: "media-1", phone: MEMBER_WA_ID, config });
    const body = JSON.parse((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body).toMatchObject({ message: "registrar nota no projeto Liga", kind: "audio_transcript" });
  });

  it("tells the member when the audio can't be transcribed, without calling UzzOPS", async () => {
    const fetchImpl = jest.fn();
    const transcribe = jest.fn(async () => {
      throw new Error("whisper down");
    });
    const { senders, run } = route({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      transcribe,
      decision: { action: "forward_audio", mediaId: "media-1" },
    });
    await expect(run()).resolves.toEqual({ ok: false, outcome: "audio_failed" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(senders.sendText).toHaveBeenCalledWith(MEMBER_WA_ID, UZZOPS_AUDIO_FAILED_TEXT, config);
  });

  it("answers images with the unsupported notice, without calling UzzOPS", async () => {
    const fetchImpl = jest.fn();
    const { senders, run } = route({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      decision: { action: "unsupported_media" },
    });
    await expect(run()).resolves.toEqual({ ok: true, outcome: "unsupported_media" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(senders.sendText).toHaveBeenCalledWith(MEMBER_WA_ID, UZZOPS_UNSUPPORTED_MEDIA_TEXT, config);
  });

  describe("files for the Hermes (contract R01)", () => {
    const media = {
      action: "forward_media" as const,
      mediaId: "media-9",
      mimeType: "application/pdf",
      filename: "Ajustes.pdf",
      caption: "Hermes, executa o A-030 #pr",
    };
    const bytes = Buffer.from("%PDF-1.4 teste");

    it("asks for a signed URL, PUTs the bytes there, confirms and delivers the reply", async () => {
      const calls: Array<{ url: string; init: RequestInit }> = [];
      const fetchImpl = jest.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        if (url.endsWith("/anexo")) {
          return jsonResponse({ type: "upload", anexo_id: "9b2f2a4e-0000-4000-8000-000000000001", upload_url: "https://x.supabase.co/storage/v1/object/upload/sign/hermes-anexos/a?token=t" });
        }
        if (url.includes("supabase.co")) return new Response(null, { status: 200 });
        return jsonResponse({ type: "text", text: "📎 Recebi *Ajustes.pdf*." });
      });
      const download = jest.fn(async () => bytes);
      const { senders, run } = route({ fetchImpl: fetchImpl as unknown as typeof fetch, download, decision: media });
      await expect(run()).resolves.toEqual({ ok: true, outcome: "replied", replyType: "text" });
      expect(download).toHaveBeenCalledWith({ mediaId: "media-9", config });
      expect(calls.map((c) => c.url)).toEqual([
        "https://uzzops.example.test/api/agent/whatsapp/anexo",
        "https://x.supabase.co/storage/v1/object/upload/sign/hermes-anexos/a?token=t",
        "https://uzzops.example.test/api/agent/whatsapp/anexo/concluir",
      ]);
      expect(JSON.parse(calls[0].init.body as string)).toEqual({
        from: MEMBER_WA_ID,
        message_id: "wamid.IN",
        nome: "Ajustes.pdf",
        mime: "application/pdf",
        tamanho: bytes.length,
      });
      expect(calls[0].init.headers).toMatchObject({ "x-uzzapp-signature": expect.any(String) });
      expect(calls[1].init).toMatchObject({ method: "PUT", headers: { "content-type": "application/pdf" } });
      expect(Buffer.from(calls[1].init.body as Uint8Array).equals(bytes)).toBe(true);
      expect(JSON.parse(calls[2].init.body as string)).toEqual({
        from: MEMBER_WA_ID,
        message_id: "wamid.IN",
        anexo_id: "9b2f2a4e-0000-4000-8000-000000000001",
        legenda: "Hermes, executa o A-030 #pr",
      });
      expect(senders.sendText).toHaveBeenCalledWith(MEMBER_WA_ID, "📎 Recebi *Ajustes.pdf*.", config);
    });

    it("UzzOPS refuses (not a Hermes requester): delivers its message, uploads nothing", async () => {
      const fetchImpl = jest.fn(async () => jsonResponse({ type: "text", text: "Por enquanto o Copiloto entende texto e áudio." }));
      const { senders, run } = route({ fetchImpl, download: jest.fn(async () => bytes), decision: media });
      await expect(run()).resolves.toMatchObject({ ok: true, outcome: "replied" });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(senders.sendText).toHaveBeenCalledWith(MEMBER_WA_ID, "Por enquanto o Copiloto entende texto e áudio.", config);
    });

    it("download or upload failure tells the member, without confirming", async () => {
      const semDownload = route({
        fetchImpl: jest.fn() as unknown as typeof fetch,
        download: jest.fn(async () => {
          throw new Error("meta down");
        }),
        decision: media,
      });
      await expect(semDownload.run()).resolves.toEqual({ ok: false, outcome: "media_failed" });
      expect(semDownload.senders.sendText).toHaveBeenCalledWith(MEMBER_WA_ID, UZZOPS_MEDIA_FAILED_TEXT, config);

      const fetchImpl = jest.fn(async (url: string) =>
        url.endsWith("/anexo")
          ? jsonResponse({ type: "upload", anexo_id: "a", upload_url: "https://x.supabase.co/up" })
          : new Response(null, { status: 403 }),
      );
      const semUpload = route({ fetchImpl: fetchImpl as unknown as typeof fetch, download: jest.fn(async () => bytes), decision: media });
      await expect(semUpload.run()).resolves.toEqual({ ok: false, outcome: "media_failed" });
      expect(fetchImpl).toHaveBeenCalledTimes(2); // never reached /concluir
    });
  });

  it("stays silent on configuration errors (adjustment 2)", async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ error: "off" }, 404));
    const { senders, run } = route({ fetchImpl });
    await expect(run()).resolves.toEqual({
      ok: false,
      outcome: "config_error",
      status: 404,
      detail: "off",
    });
    expect(senders.sendText).not.toHaveBeenCalled();
  });

  it("warns the member on timeout (adjustment 2)", async () => {
    const hangingFetch = jest.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const { senders, run } = route({ fetchImpl: hangingFetch as unknown as typeof fetch, timeoutMs: 20 });
    await expect(run()).resolves.toMatchObject({ ok: false, outcome: "unavailable" });
    expect(senders.sendText).toHaveBeenCalledWith(MEMBER_WA_ID, UZZOPS_UNAVAILABLE_TEXT, config);
  });

  it("does nothing for reactions", async () => {
    const fetchImpl = jest.fn();
    const { senders, run } = route({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      decision: { action: "ignore" },
    });
    await expect(run()).resolves.toEqual({ ok: true, outcome: "ignored" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(senders.sendText).not.toHaveBeenCalled();
  });

  it("never logs the phone, the message or the secret", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const failing = jest.fn(async () => jsonResponse({}, 500));
      await route({ fetchImpl: failing }).run();
      await route({ fetchImpl: jest.fn(async () => jsonResponse({}, 401)) }).run();
      const logged = JSON.stringify([...warn.mock.calls, ...error.mock.calls]);
      expect(error).toHaveBeenCalled();
      expect(logged).not.toContain(MEMBER_WA_ID);
      expect(logged).not.toContain("o que tenho hoje");
      expect(logged).not.toContain(SECRET);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });
});

describe("audio for the Hermes (forwarded voice notes and audio files)", () => {
  const base = { clientId: UZZAI_CLIENT, phone: MEMBER_WA_ID, env };

  it("own voice note stays a Copiloto message; forwarded one and audio documents become transcripts", () => {
    expect(decideUzzopsRoute({ ...base, type: "audio", mediaId: "a1", mimeType: "audio/ogg; codecs=opus" })).toEqual({
      action: "forward_audio",
      mediaId: "a1",
    });
    expect(decideUzzopsRoute({ ...base, type: "audio", mediaId: "a2", mimeType: "audio/ogg; codecs=opus", forwarded: true })).toEqual({
      action: "forward_media",
      mediaId: "a2",
      mimeType: "audio/ogg; codecs=opus",
      filename: null,
      caption: "",
      transcribe: true,
    });
    expect(
      decideUzzopsRoute({ ...base, type: "document", mediaId: "a3", mimeType: "audio/mpeg", filename: "Otavio ajustes.mp3" }),
    ).toMatchObject({ action: "forward_media", transcribe: true, filename: "Otavio ajustes.mp3" });
    expect(decideUzzopsRoute({ ...base, type: "document", mediaId: "d1", mimeType: "application/pdf" })).not.toHaveProperty("transcribe");
  });

  it("names: Whisper gets the real extension; the Hermes gets a .md", () => {
    const quando = new Date("2026-12-07T21:35:10Z"); // 18:35:10 em São Paulo
    expect(audioNames("audio/ogg; codecs=opus", null, quando)).toEqual({ whisperName: "audio.ogg", mdName: "transcricao-audio-183510.md" });
    expect(audioNames("audio/mpeg", "Otavio ajustes.mp3")).toEqual({ whisperName: "Otavio ajustes.mp3", mdName: "Otavio ajustes-transcricao.md" });
    expect(audioNames("audio/mp4", "nota")).toEqual({ whisperName: "nota.m4a", mdName: "nota-transcricao.md" });
    expect(transcriptMarkdown({ text: " trocar o título ", filename: null })).toMatch(/Transcrição de áudio \(automática\)[\s\S]*Whisper[\s\S]*trocar o título\n$/);
  });

  const audio = {
    action: "forward_media" as const,
    mediaId: "a2",
    mimeType: "audio/ogg; codecs=opus",
    filename: null,
    caption: "",
    transcribe: true,
  };

  const route = (overrides: Partial<Parameters<typeof routeMessageToUzzops>[0]>) => {
    const senders = makeSenders();
    return {
      senders,
      run: () =>
        routeMessageToUzzops({
          decision: audio,
          phone: MEMBER_WA_ID,
          messageId: "wamid.AUDIO",
          config,
          env,
          senders,
          ...overrides,
        }),
    };
  };

  it("transcribes the forwarded voice note and uploads the transcript as .md", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = jest.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith("/anexo")) return jsonResponse({ type: "upload", anexo_id: "id-1", upload_url: "https://x.supabase.co/up" });
      if (url.includes("supabase.co")) return new Response(null, { status: 200 });
      return jsonResponse({ type: "text", text: "📎 Recebi *transcricao-audio.md*." });
    });
    const transcribeFile = jest.fn(async () => "Otávio pediu para trocar o título da home");
    const { senders, run } = route({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      download: jest.fn(async () => Buffer.from("OggS fake audio")),
      transcribeFile,
    });
    await expect(run()).resolves.toMatchObject({ ok: true, outcome: "replied" });
    expect(transcribeFile).toHaveBeenCalledWith(expect.objectContaining({ mimeType: "audio/ogg; codecs=opus", filename: "audio.ogg" }));
    const pedido = JSON.parse(calls[0].init.body as string);
    expect(pedido).toMatchObject({ mime: "text/markdown" });
    expect(pedido.nome).toMatch(/^transcricao-audio-\d{6}\.md$/);
    const enviado = Buffer.from(calls[1].init.body as Uint8Array).toString("utf8");
    expect(pedido.tamanho).toBe(Buffer.byteLength(enviado, "utf8"));
    expect(enviado).toContain("Otávio pediu para trocar o título da home");
    expect(calls[1].init).toMatchObject({ headers: { "content-type": "text/markdown" } });
    expect(senders.sendText).toHaveBeenCalledWith(MEMBER_WA_ID, "📎 Recebi *transcricao-audio.md*.", config);
  });

  it("audio over 25 MB: tells the member, transcribes and uploads nothing", async () => {
    const fetchImpl = jest.fn();
    const transcribeFile = jest.fn();
    const { senders, run } = route({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      download: jest.fn(async () => Buffer.alloc(UZZOPS_MAX_AUDIO_BYTES + 1)),
      transcribeFile,
    });
    await expect(run()).resolves.toEqual({ ok: false, outcome: "media_failed" });
    expect(transcribeFile).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(senders.sendText).toHaveBeenCalledWith(MEMBER_WA_ID, UZZOPS_AUDIO_TOO_BIG_TEXT, config);
  });

  it("transcription failure: tells the member, uploads nothing", async () => {
    const fetchImpl = jest.fn();
    const { senders, run } = route({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      download: jest.fn(async () => Buffer.from("x")),
      transcribeFile: jest.fn(async () => {
        throw new Error("whisper down");
      }),
    });
    await expect(run()).resolves.toEqual({ ok: false, outcome: "audio_failed" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(senders.sendText).toHaveBeenCalledWith(MEMBER_WA_ID, UZZOPS_AUDIO_FAILED_TEXT, config);
  });
});
