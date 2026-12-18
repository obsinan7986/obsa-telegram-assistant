"use strict";

const http = require("node:http");
const { Bot, GrammyError, HttpError } = require("grammy");
const config = require("./config");
const state = require("./state");
const { generateAssistantReply } = require("./gemini");

const bot = new Bot(config.telegramBotToken);
let isShuttingDown = false;
let healthServer = null;

/**
 * Formats a readable display name for a Telegram user.
 * @param {import("@grammyjs/types").User | undefined} user
 * @returns {string}
 */
function formatSenderName(user) {
  if (!user) return "Unknown user";
  const fullName = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
  return fullName || (user.username ? `@${user.username}` : `User ${user.id}`);
}

/**
 * Verifies that the business connection belongs to OWNER_ID and is active.
 * Fetches connection details from Telegram if not yet cached (e.g. after bot restart).
 * @param {import("grammy").Context} ctx
 * @returns {Promise<import("@grammyjs/types").BusinessConnection | null>}
 */
async function verifyOwnerConnection(ctx) {
  const connectionId = ctx.businessConnectionId;
  if (!connectionId) return null;

  let connection = state.getConnection(connectionId);
  if (!connection) {
    try {
      connection = await ctx.getBusinessConnection();
      state.setConnection(connection);
    } catch (error) {
      const details = error instanceof Error ? error.message : String(error);
      console.error(`[Business] Failed to fetch connection ${connectionId}: ${details}`);
      return null;
    }
  }

  if (!connection.user || connection.user.id !== config.ownerId) {
    console.warn(
      `[Security] Ignored business connection ${connectionId} belonging to user ${connection.user?.id ?? "unknown"}.`
    );
    return null;
  }

  if (!connection.is_enabled) {
    return null;
  }

  if (connection.rights && !connection.rights.can_reply) {
    console.warn("[Business] Connection is active, but 'Reply to messages' permission is disabled in Telegram settings.");
    return null;
  }

  return connection;
}

/**
 * Sends a typing indicator through the business connection without throwing on failure.
 * @param {import("grammy").Context} ctx
 */
async function sendTypingSafely(ctx) {
  try {
    await ctx.replyWithChatAction("typing");
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error);
    console.warn(`[Telegram] Could not send typing indicator: ${details}`);
  }
}

/**
 * Sends an urgent alert to the owner's private chat with the bot.
 * @param {number} targetChatId
 * @param {import("@grammyjs/types").User} sender
 * @param {string} messageText
 * @param {string} reason
 */
async function notifyOwnerUrgent(targetChatId, sender, messageText, reason) {
  const senderLabel = formatSenderName(sender);
  const usernameLine = sender.username ? `Username: @${sender.username}` : `User ID: ${sender.id}`;
  const reasonLine = reason ? `Reason: ${reason}` : "Reason: Marked urgent by assistant.";

  const alertText = [
    "Urgent message alert",
    `From: ${senderLabel}`,
    usernameLine,
    reasonLine,
    "",
    `Message: "${messageText}"`,
  ].join("\n");

  try {
    await bot.api.sendMessage(targetChatId, alertText);
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error);
    console.error(
      `[Notify] Failed to alert owner (${targetChatId}). Make sure you sent /start to your bot in Telegram. Error: ${details}`
    );
  }
}

// Track business connection changes (connected, disconnected, or permissions updated).
bot.on("business_connection", (ctx) => {
  const conn = ctx.businessConnection;
  if (!conn.user || conn.user.id !== config.ownerId) {
    console.warn(`[Security] Ignored unauthorized business_connection from user ${conn.user?.id ?? "unknown"}.`);
    return;
  }

  state.setConnection(conn);
  const canReply = Boolean(conn.rights && conn.rights.can_reply);
  console.log(
    `[Business] Connection updated for ${config.ownerName} (${conn.user.id}): enabled=${conn.is_enabled}, can_reply=${canReply}`
  );
});

// Allow the owner to initialize their direct chat with the bot for urgent alerts.
bot.command("start", async (ctx) => {
  if (ctx.businessConnectionId) return;
  if (!ctx.chat || ctx.chat.type !== "private") return;
  if (!ctx.from || ctx.from.id !== config.ownerId) return;

  await ctx.reply(
    `Hi ${config.ownerName}! Your Telegram Business assistant is online 24/7 with MongoDB Atlas memory and model "${config.geminiModel}". I will notify you here whenever an incoming message looks urgent.`
  );
});

// Handle incoming and outgoing messages in Telegram Business private chats.
bot.on("business_message", async (ctx) => {
  const msg = ctx.businessMessage;
  if (!msg || msg.chat.type !== "private") return;

  const connection = await verifyOwnerConnection(ctx);
  if (!connection) return;

  // Never reply to messages sent by this bot or any other business bot.
  if (msg.sender_business_bot) return;

  // Never reply to messages from other bots.
  if (!msg.from || msg.from.is_bot) return;

  const chatId = msg.chat.id;
  const text = typeof msg.text === "string" ? msg.text.trim() : "";

  // If the owner replies manually in a chat, pause the bot there for 30 minutes.
  if (msg.from.id === config.ownerId) {
    await state.enqueueChatTask(chatId, async () => {
      try {
        await state.pauseChat(chatId, text);
        console.log(`[Pause] ${config.ownerName} replied in chat ${chatId}. Bot paused in this chat for 30 minutes.`);
      } catch (error) {
        const details = error instanceof Error ? error.message : String(error);
        console.error(`[DB] Failed to save pause for chat ${chatId}: ${details}`);
      }
    });
    return;
  }

  // Only process incoming private text messages.
  if (!text) return;

  await state.enqueueChatTask(chatId, async () => {
    let history = [];
    try {
      await state.addMessage(chatId, "user", text);

      if (await state.isChatPaused(chatId)) {
        console.log(`[Pause] Chat ${chatId} is paused. Stored message for context without replying.`);
        return;
      }

      history = await state.getHistory(chatId);
    } catch (error) {
      const details = error instanceof Error ? error.message : String(error);
      console.error(`[DB] Failed to read/write chat ${chatId}: ${details}`);
      return;
    }

    await sendTypingSafely(ctx);

    const senderName = formatSenderName(msg.from);
    const result = await generateAssistantReply(history, senderName, () => sendTypingSafely(ctx));

    // Never send error text to the sender if Gemini failed or hit a rate limit.
    if (!result) return;

    // Re-check in case the owner stepped in manually while Gemini was generating.
    try {
      if (await state.isChatPaused(chatId)) {
        console.log(`[Pause] ${config.ownerName} stepped into chat ${chatId} during generation. Skipping bot reply.`);
        return;
      }
    } catch (error) {
      const details = error instanceof Error ? error.message : String(error);
      console.error(`[DB] Failed to re-check pause for chat ${chatId}: ${details}`);
      return;
    }

    try {
      await ctx.reply(result.reply);
      await state.addMessage(chatId, "model", result.reply);
      console.log(`[Reply] Replied in chat ${chatId} (${result.language}${result.isUrgent ? ", URGENT" : ""}).`);
    } catch (error) {
      const details = error instanceof Error ? error.message : String(error);
      console.error(`[Telegram] Failed to send reply or save history for chat ${chatId}: ${details}`);
      return;
    }

    if (result.isUrgent) {
      await notifyOwnerUrgent(connection.user_chat_id || config.ownerId, msg.from, text, result.urgentReason);
    }
  });
});

bot.catch((err) => {
  const error = err.error;
  if (error instanceof GrammyError) {
    if (error.error_code === 409) {
      console.error(
        "[Bot] 409 Conflict: Another copy of this bot is polling Telegram! Stop any copy running on your PC or another server."
      );
      return;
    }
    console.error(`[Bot] Telegram API error (${error.error_code}): ${error.description}`);
  } else if (error instanceof HttpError) {
    console.error(`[Bot] Network error reaching Telegram: ${error.message}`);
  } else {
    console.error("[Bot] Unexpected error:", error);
  }
});

/**
 * Starts a minimal HTTP health server when PORT is set (required by Render Web Services).
 * Skipped when running locally or as a Render Background Worker without PORT.
 */
function startHealthServer() {
  const rawPort = process.env.PORT;
  if (!rawPort) return;

  const port = Number(rawPort);
  if (!Number.isInteger(port) || port <= 0) return;

  healthServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("OK");
  });

  healthServer.listen(port, "0.0.0.0", () => {
    console.log(`[Health] HTTP health server listening on port ${port}`);
  });
}

/**
 * Stops Telegram polling, HTTP health server, and MongoDB connection cleanly.
 * @param {string} signal
 * @param {number} exitCode
 */
async function shutdown(signal, exitCode = 0) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`\n[Bot] Received ${signal}. Stopping gracefully...`);
  try {
    await bot.stop();
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error);
    console.error(`[Bot] Error stopping polling: ${details}`);
  }

  if (healthServer) {
    await new Promise((resolve) => healthServer.close(() => resolve()));
  }

  await state.close();
  process.exit(exitCode);
}

process.on("SIGINT", () => shutdown("SIGINT", 0));
process.on("SIGTERM", () => shutdown("SIGTERM", 0));

process.on("uncaughtException", (error) => {
  console.error("[Fatal] Uncaught exception:", error);
  shutdown("uncaughtException", 1);
});

process.on("unhandledRejection", (reason) => {
  console.error("[Fatal] Unhandled promise rejection:", reason);
  shutdown("unhandledRejection", 1);
});

async function main() {
  await state.connect();
  startHealthServer();

  await bot.start({
    allowed_updates: ["message", "business_connection", "business_message"],
    onStart: (botInfo) => {
      console.log(`[Bot] @${botInfo.username} is running.`);
      console.log(`[Bot] Owner ID: ${config.ownerId} (${config.ownerName})`);
      console.log(`[Bot] Gemini Model: ${config.geminiModel}`);
      console.log("[Bot] Listening for Telegram Business messages...");
    },
  });
}

main().catch(async (error) => {
  if (error instanceof GrammyError && error.error_code === 409) {
    console.error(
      "[Startup] 409 Conflict: Another copy of this bot is already polling Telegram. Stop any instance running on your PC or another host, then restart."
    );
  } else {
    const details = error instanceof Error ? error.message : String(error);
    console.error(`[Startup] Fatal error: ${details}`);
  }
  await state.close();
  process.exit(1);
});
