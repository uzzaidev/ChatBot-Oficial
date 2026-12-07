import { parseMessage } from "@/nodes/parseMessage";

const payload = (message: Record<string, unknown>) =>
  ({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "waba",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "5554000000000", phone_number_id: "1" },
              contacts: [{ profile: { name: "PV" }, wa_id: "555499991234" }],
              messages: [{ from: "555499991234", id: "wamid.X", timestamp: "1", ...message }],
            },
          },
        ],
      },
    ],
  }) as any;

describe("parseMessage: forwarded flag (UzzOPS bridge, 07/12/2026)", () => {
  it("marks forwarded and frequently forwarded messages", () => {
    const audio = { type: "audio", audio: { id: "m1", mime_type: "audio/ogg; codecs=opus" } };
    expect(parseMessage(payload({ ...audio, context: { forwarded: true } })).forwarded).toBe(true);
    expect(parseMessage(payload({ ...audio, context: { frequently_forwarded: true } })).forwarded).toBe(true);
  });

  it("leaves the field out for normal messages (nothing changes for other flows)", () => {
    const parsed = parseMessage(payload({ type: "audio", audio: { id: "m1", mime_type: "audio/ogg" } }));
    expect(parsed).not.toHaveProperty("forwarded");
    expect(parsed.metadata).toEqual({ id: "m1", mimeType: "audio/ogg" });
  });
});
