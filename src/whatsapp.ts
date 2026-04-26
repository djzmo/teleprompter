import { Client, LocalAuth, MessageMedia, GroupChat } from "whatsapp-web.js";
import * as qrcode from "qrcode-terminal";
import { config } from "./config";
import logger from "./logger";

export class WhatsAppForwarder {
    private client: Client;
    private targetGroupId: string | null = null;
    private isReady: boolean = false;

    constructor() {
        this.client = new Client({
            authStrategy: new LocalAuth({
                dataPath: "./.wwebjs_auth",
            }),
            puppeteer: {
                headless: true,
                protocolTimeout: 60000,
                args: [
                    "--no-sandbox",
                    "--disable-setuid-sandbox",
                    "--disable-dev-shm-usage",
                    "--disable-accelerated-2d-canvas",
                    "--no-first-run",
                    "--disable-gpu",
                ],
            },
        });

        this.setupEventHandlers();
    }

    private setupEventHandlers(): void {
        this.client.on("qr", (qr) => {
            logger.info("WhatsApp QR code received. Scan with your phone:");
            console.log(""); // Empty line for readability
            qrcode.generate(qr, { small: true });
            console.log(""); // Empty line for readability
        });

        this.client.on("authenticated", () => {
            logger.info("WhatsApp authenticated successfully");
        });

        this.client.on("auth_failure", (msg) => {
            logger.error("WhatsApp authentication failed", { error: msg });
        });

        this.client.on("disconnected", (reason) => {
            logger.warn("WhatsApp client disconnected", { reason });
            this.isReady = false;
        });
    }

    async initialize(): Promise<void> {
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                reject(new Error("WhatsApp initialization timed out after 120 seconds"));
            }, 120000);

            this.client.on("ready", async () => {
                clearTimeout(timeout);
                logger.info("WhatsApp client is ready");
                this.isReady = true;

                try {
                    await this.findTargetGroup();
                    resolve();
                } catch (error) {
                    reject(error);
                }
            });

            this.client.initialize().catch((err) => {
                clearTimeout(timeout);
                reject(err);
            });
        });
    }

    private async findTargetGroup(): Promise<void> {
        const chats = await this.client.getChats();
        const targetName = config.whatsapp.groupName.toLowerCase();

        const group = chats.find((chat) => {
            return chat.isGroup && chat.name.toLowerCase() === targetName;
        });

        if (!group) {
            // List available groups for debugging
            const groups = chats
                .filter((chat) => chat.isGroup)
                .map((chat) => chat.name);
            logger.error(
                `Target WhatsApp group "${config.whatsapp.groupName}" not found.`
            );
            logger.info("Available groups:", { groups });
            throw new Error(
                `WhatsApp group "${config.whatsapp.groupName}" not found. Check your WHATSAPP_GROUP_NAME setting.`
            );
        }

        this.targetGroupId = group.id._serialized;
        logger.info(
            `Found target WhatsApp group: "${group.name}" (${this.targetGroupId})`
        );
    }

    async sendMessage(
        text: string,
        media?: {
            buffer: Buffer;
            filename?: string;
            mimetype?: string;
        }
    ): Promise<void> {
        if (!this.isReady) {
            logger.warn("WhatsApp client not ready, skipping message");
            return;
        }

        if (!this.targetGroupId) {
            logger.warn("No target group set, skipping message");
            return;
        }

        try {
            if (media) {
                const messageMedia = new MessageMedia(
                    media.mimetype || "application/octet-stream",
                    media.buffer.toString("base64"),
                    media.filename || "file"
                );

                await this.client.sendMessage(this.targetGroupId, messageMedia, {
                    caption: text || undefined,
                });
                logger.info(`Forwarded message with media to WhatsApp group`);
            } else if (text) {
                await this.client.sendMessage(this.targetGroupId, text);
                logger.info(`Forwarded text message to WhatsApp group`);
            }
        } catch (error: any) {
            logger.error("Failed to send WhatsApp message", {
                error: error.message,
            });
            throw error;
        }
    }

    async disconnect(): Promise<void> {
        if (this.client) {
            await this.client.destroy();
            logger.info("WhatsApp client disconnected");
        }
    }
}
