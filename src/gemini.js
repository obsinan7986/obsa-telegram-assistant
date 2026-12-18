"use strict";

const { GoogleGenAI, Type } = require("@google/genai");
const config = require("./config");

const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });

const MAX_RETRIES = 2;
const BASE_RETRY_DELAY_MS = 1500;

const RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    language: {
      type: Type.STRING,
      format: "enum",
      enum: ["Afaan Oromoo", "Amharic", "English"],
      description: "Detected language of the sender's latest message: 'Afaan Oromoo', 'Amharic', or 'English'.",
    },
    reply: {
      type: Type.STRING,
      description: "Short, polite, natural assistant reply (1 to 3 sentences) written 100% in the selected language.",
    },
    isUrgent: {
      type: Type.BOOLEAN,
      description: "True only if the message is urgent, time-sensitive, an emergency, or requires obsa's immediate attention.",
    },
    urgentReason: {
      type: Type.STRING,
      description: "Short English note explaining why the message is urgent, or empty string if not urgent.",
    },
  },
  required: ["language", "reply", "isUrgent", "urgentReason"],
};

/**
 * Builds the system instruction defining obsa's assistant persona and safety rules.
 * @param {string} senderName
 * @param {boolean} hasPriorAssistantReply
 * @returns {string}
 */
function buildSystemInstruction(senderName, hasPriorAssistantReply) {
  const introGuidance = hasPriorAssistantReply
    ? `You already introduced yourself earlier in this chat. Stay natural, polite, and never pretend to be ${config.ownerName}.`
    : `This is the start of your interaction in the recent history. Briefly introduce yourself as ${config.ownerName}'s assistant (never pretend to be ${config.ownerName}).`;

  return [
    `You are the personal Telegram assistant for ${config.ownerName}. You are an AI assistant, NOT ${config.ownerName} himself.`,
    introGuidance,
    `The person messaging ${config.ownerName}'s account is "${senderName}".`,
    "",
    "LANGUAGE MATCHING (MOST IMPORTANT RULE):",
    "First, detect the language of the sender's LATEST message (even if earlier messages in the chat were in a different language):",
    "- If the latest message is in English -> set language='English' and write the entire reply in natural English.",
    "- If the latest message is in Afaan Oromoo (e.g. 'Akkam', 'Nagaa', 'Maal', 'Galatoomi', 'Jirta') -> set language='Afaan Oromoo' and write the entire reply in natural Afaan Oromoo (Qubee). Example style: 'Akkam jirtu! Ani gargaaraa obsa ti. Ergaa keessan obsaaf nan dabarsa.'",
    "- If the latest message is in Amharic (Ethiopic script like 'ሰላም', 'እንዴት ነህ' OR Latin/Romanized Amharic like 'selam', 'endemin neh', 'dehna') -> set language='Amharic' and write the entire reply in natural Amharic (use Ethiopic script if they used Ethiopic script, or match their style). Example style: 'ሰላም! የobsa ረዳት ነኝ። መልዕክትዎን ለobsa አደርሳለሁ።'",
    "- Never mix two languages in one reply. If the latest message is only 'ok', 'hi', or emojis, match the most recent clear language in the chat or default to English.",
    "",
    "OTHER STRICT RULES:",
    "1. Length & Style: Keep every reply short, polite, and natural — strictly 1 to 3 sentences. Plain text only (no markdown headings, no bullet lists).",
    `2. Unknown answers: If you do not know the answer (for example about ${config.ownerName}'s schedule, location, availability, or personal decisions), clearly say you will let ${config.ownerName} know about the message.`,
    `3. Never invent facts, guess details, make promises or commitments on ${config.ownerName}'s behalf, agree to payments/money/prices, or share any private information.`,
    `4. Urgency: Set isUrgent=true if the message seems urgent, time-sensitive, an emergency, involves an urgent financial/account issue, someone is distressed/upset, or they explicitly need ${config.ownerName} urgently. Otherwise set isUrgent=false.`,
  ].join("\n");
}

/**
 * Normalizes chat history into valid Gemini Content turns starting with "user"
 * and merging consecutive turns with the same role.
 * @param {Array<{ role: "user" | "model", text: string }>} history
 * @returns {Array<{ role: "user" | "model", parts: Array<{ text: string }> }>}
 */
function formatContents(history) {
  const normalized = [];

  for (const entry of history) {
    // Gemini multi-turn history should start with a user turn.
    if (normalized.length === 0 && entry.role !== "user") {
      continue;
    }

    const last = normalized[normalized.length - 1];
    if (last && last.role === entry.role) {
      last.parts[0].text += `\n${entry.text}`;
    } else {
      normalized.push({
        role: entry.role,
        parts: [{ text: entry.text }],
      });
    }
  }

  return normalized;
}

/**
 * Checks whether an error looks like a transient rate limit or server issue.
 * @param {unknown} error
 * @returns {boolean}
 */
function isRetryableError(error) {
  const status = error && typeof error === "object" ? error.status : undefined;
  if (status === 429 || status === 500 || status === 503) {
    return true;
  }

  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return (
    message.includes("429") ||
    message.includes("resource_exhausted") ||
    message.includes("rate limit") ||
    message.includes("temporarily unavailable")
  );
}

/**
 * Delays execution for a given number of milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Generates an assistant reply and urgency classification using Gemini.
 * Returns null if the API fails after retries so the caller never sends error text to users.
 *
 * @param {Array<{ role: "user" | "model", text: string }>} history
 * @param {string} senderName
 * @param {() => Promise<void>} [onRetryTyping]
 * @returns {Promise<{ language: string, reply: string, isUrgent: boolean, urgentReason: string } | null>}
 */
async function generateAssistantReply(history, senderName, onRetryTyping) {
  const contents = formatContents(history);
  if (contents.length === 0) {
    return null;
  }

  const hasPriorAssistantReply = history.some((item) => item.role === "model");
  const systemInstruction = buildSystemInstruction(senderName, hasPriorAssistantReply);

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model: config.geminiModel,
        contents,
        config: {
          systemInstruction,
          temperature: 0.4,
          responseMimeType: "application/json",
          responseSchema: RESPONSE_SCHEMA,
        },
      });

      const rawText = response && response.text ? response.text.trim() : "";
      if (!rawText) {
        console.error("[Gemini] Empty response received.");
        return null;
      }

      const parsed = JSON.parse(rawText);
      const reply = typeof parsed.reply === "string" ? parsed.reply.trim() : "";
      if (!reply) {
        console.error("[Gemini] Parsed JSON missing non-empty reply field.");
        return null;
      }

      return {
        language: typeof parsed.language === "string" ? parsed.language : "Unknown",
        reply,
        isUrgent: Boolean(parsed.isUrgent),
        urgentReason: typeof parsed.urgentReason === "string" ? parsed.urgentReason.trim() : "",
      };
    } catch (error) {
      const shouldRetry = attempt < MAX_RETRIES && isRetryableError(error);
      if (shouldRetry) {
        const delayMs = BASE_RETRY_DELAY_MS * (attempt + 1);
        console.warn(`[Gemini] Rate limit or transient error (attempt ${attempt + 1}). Retrying in ${delayMs}ms...`);
        await sleep(delayMs);
        if (onRetryTyping) {
          await onRetryTyping();
        }
        continue;
      }

      const details = error instanceof Error ? error.message : String(error);
      console.error(`[Gemini] Generation failed: ${details}`);
      return null;
    }
  }

  return null;
}

module.exports = {
  generateAssistantReply,
};
