import dotenv from "dotenv";
import path from "path";

dotenv.config({ path: path.resolve(__dirname, "..", ".env") });

function requireEnv(key: string): string {
    const value = process.env[key];
    if (!value) {
        throw new Error(`Missing required environment variable: ${key}`);
    }
    return value;
}

export const config = {
    telegram: {
        apiId: parseInt(requireEnv("TELEGRAM_API_ID"), 10),
        apiHash: requireEnv("TELEGRAM_API_HASH"),
        phoneNumber: requireEnv("TELEGRAM_PHONE_NUMBER"),
        channels: requireEnv("TELEGRAM_CHANNELS")
            .split(",")
            .map((ch) => {
                const parts = ch.trim().split(":");
                const entityId = parts[0];
                const topicId = parts.length > 1 ? parseInt(parts[1], 10) : null;
                return { entityId, topicId, originalString: ch.trim() };
            })
            .filter((ch) => Boolean(ch.entityId)),
        sessionFile: path.resolve(__dirname, "..", "telegram.session"),
    },
    whatsapp: {
        groupName: requireEnv("WHATSAPP_GROUP_NAME"),
        // Optional stable group id (e.g. 1203...@g.us). Prefer this over name lookup.
        groupId: process.env.WHATSAPP_GROUP_ID || "",
    },
    general: {
        logLevel: process.env.LOG_LEVEL || "info",
        includeSourceChannel: process.env.INCLUDE_SOURCE_CHANNEL !== "false",
        forwardMedia: process.env.FORWARD_MEDIA !== "false",
    },
};
