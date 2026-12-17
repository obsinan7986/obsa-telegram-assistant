"use strict";

require("dotenv").config({ quiet: true });

/**
 * Reads a required environment variable and throws a clear error if missing.
 * @param {string} name
 * @returns {string}
 */
function requireEnv(name) {
  const value = process.env[name];
  if (!value || !value.trim()) {
    throw new Error(`Missing required environment variable: ${name}. Check your .env file or host environment settings.`);
  }
  return value.trim();
}

/**
 * Parses and validates the Telegram numeric user ID from OWNER_ID.
 * @returns {number}
 */
function parseOwnerId() {
  const raw = requireEnv("OWNER_ID");
  const ownerId = Number(raw);
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0) {
    throw new Error(`OWNER_ID must be a positive Telegram numeric user ID. Received: "${raw}"`);
  }
  return ownerId;
}

/**
 * Parses and validates the MongoDB Atlas connection string.
 * @returns {string}
 */
function parseMongoUri() {
  const uri = requireEnv("MONGODB_URI");
  if (!uri.startsWith("mongodb://") && !uri.startsWith("mongodb+srv://")) {
    throw new Error("MONGODB_URI must start with mongodb:// or mongodb+srv://");
  }
  return uri;
}

const config = Object.freeze({
  telegramBotToken: requireEnv("TELEGRAM_BOT_TOKEN"),
  ownerId: parseOwnerId(),
  geminiApiKey: requireEnv("GEMINI_API_KEY"),
  geminiModel: requireEnv("GEMINI_MODEL"),
  mongodbUri: parseMongoUri(),
  mongodbDbName: (process.env.MONGODB_DB_NAME && process.env.MONGODB_DB_NAME.trim()) || "obsa_assistant",
  ownerName: "obsa",
  maxHistoryMessages: 10,
  pauseDurationMs: 30 * 60 * 1000, // 30 minutes
});

module.exports = config;
