"use strict";

const { MongoClient, ServerApiVersion } = require("mongodb");
const config = require("./config");

const client = new MongoClient(config.mongodbUri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

let chatsCol = null;
const businessConnections = new Map();
const chatQueues = new Map();

/**
 * Returns the initialized MongoDB chats collection.
 * @returns {import("mongodb").Collection}
 */
function getChatsCollection() {
  if (!chatsCol) {
    throw new Error("MongoDB is not connected yet. Call state.connect() first.");
  }
  return chatsCol;
}

/**
 * Connects to MongoDB Atlas and verifies connectivity with a ping.
 * @returns {Promise<void>}
 */
async function connect() {
  await client.connect();
  const db = client.db(config.mongodbDbName);
  await db.command({ ping: 1 });
  chatsCol = db.collection("chats");
  console.log(`[DB] Connected to MongoDB Atlas (database: ${config.mongodbDbName}, collection: chats).`);
}

/**
 * Closes the MongoDB Atlas client cleanly during shutdown.
 * @returns {Promise<void>}
 */
async function close() {
  try {
    await client.close();
    console.log("[DB] MongoDB connection closed.");
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error);
    console.error(`[DB] Error closing MongoDB connection: ${details}`);
  }
}

/**
 * Appends a message to a chat's MongoDB document, keeping only the last 10 messages.
 * @param {number} chatId
 * @param {"user" | "model"} role
 * @param {string} text
 * @returns {Promise<void>}
 */
async function addMessage(chatId, role, text) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed) return;

  const now = new Date();
  await getChatsCollection().updateOne(
    { _id: chatId },
    {
      $push: {
        messages: {
          $each: [{ role, text: trimmed, createdAt: now }],
          $slice: -config.maxHistoryMessages,
        },
      },
      $set: { updatedAt: now },
      $setOnInsert: { pausedUntil: null },
    },
    { upsert: true }
  );
}

/**
 * Returns the stored last 10 messages for a given chat from MongoDB Atlas.
 * @param {number} chatId
 * @returns {Promise<Array<{ role: "user" | "model", text: string }>>}
 */
async function getHistory(chatId) {
  const doc = await getChatsCollection().findOne(
    { _id: chatId },
    { projection: { messages: 1 } }
  );

  if (!doc || !Array.isArray(doc.messages)) {
    return [];
  }

  return doc.messages.map((msg) => ({
    role: msg.role === "model" ? "model" : "user",
    text: String(msg.text || ""),
  }));
}

/**
 * Pauses automated replies in a specific chat for 30 minutes in MongoDB Atlas.
 * Optionally records the owner's manual message in the last 10 messages.
 * @param {number} chatId
 * @param {string} [ownerDirectText]
 * @returns {Promise<void>}
 */
async function pauseChat(chatId, ownerDirectText) {
  const now = new Date();
  const pausedUntil = new Date(now.getTime() + config.pauseDurationMs);
  const trimmed = typeof ownerDirectText === "string" ? ownerDirectText.trim() : "";

  if (trimmed) {
    await getChatsCollection().updateOne(
      { _id: chatId },
      {
        $set: { pausedUntil, updatedAt: now },
        $push: {
          messages: {
            $each: [
              {
                role: "model",
                text: `[${config.ownerName} replied directly]: ${trimmed}`,
                createdAt: now,
              },
            ],
            $slice: -config.maxHistoryMessages,
          },
        },
      },
      { upsert: true }
    );
    return;
  }

  await getChatsCollection().updateOne(
    { _id: chatId },
    {
      $set: { pausedUntil, updatedAt: now },
      $setOnInsert: { messages: [] },
    },
    { upsert: true }
  );
}

/**
 * Returns true if the chat is currently paused in MongoDB Atlas.
 * Clears expired pause timestamps automatically.
 * @param {number} chatId
 * @returns {Promise<boolean>}
 */
async function isChatPaused(chatId) {
  const doc = await getChatsCollection().findOne(
    { _id: chatId },
    { projection: { pausedUntil: 1 } }
  );

  if (!doc || !doc.pausedUntil) {
    return false;
  }

  const pausedUntilMs = new Date(doc.pausedUntil).getTime();
  if (Number.isNaN(pausedUntilMs) || Date.now() >= pausedUntilMs) {
    await getChatsCollection().updateOne(
      { _id: chatId },
      { $set: { pausedUntil: null, updatedAt: new Date() } }
    );
    return false;
  }

  return true;
}

/**
 * Caches a Telegram BusinessConnection object by its connection ID.
 * @param {import("@grammyjs/types").BusinessConnection} connection
 */
function setConnection(connection) {
  if (connection && connection.id) {
    businessConnections.set(connection.id, connection);
  }
}

/**
 * Retrieves a cached BusinessConnection by its connection ID.
 * @param {string} connectionId
 * @returns {import("@grammyjs/types").BusinessConnection | undefined}
 */
function getConnection(connectionId) {
  return businessConnections.get(connectionId);
}

/**
 * Serializes async message handling per chat so rapid consecutive messages
 * from the same sender do not race on history, typing, or replies.
 * @param {number} chatId
 * @param {() => Promise<void>} task
 * @returns {Promise<void>}
 */
function enqueueChatTask(chatId, task) {
  const previous = chatQueues.get(chatId) || Promise.resolve();
  const next = previous.then(task, task).finally(() => {
    if (chatQueues.get(chatId) === next) {
      chatQueues.delete(chatId);
    }
  });
  chatQueues.set(chatId, next);
  return next;
}

module.exports = {
  connect,
  close,
  addMessage,
  getHistory,
  pauseChat,
  isChatPaused,
  setConnection,
  getConnection,
  enqueueChatTask,
};
