import { Client, LocalAuth, MessageMedia } from "whatsapp-web.js";
import * as qrcode from "qrcode-terminal";
import { config } from "./config";
import logger from "./logger";

const INIT_TIMEOUT_MS = 300_000;
const POST_READY_WAIT_MS = 5_000;

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
    if (!error) return "unknown error";
    if (typeof error === "string") return error;
    const anyErr = error as any;
    return (
        anyErr?.message ||
        anyErr?.originalMessage ||
        anyErr?.stack ||
        String(error)
    );
}

export class WhatsAppForwarder {
    private client: Client;
    private targetGroupId: string | null = null;
    private isReady: boolean = false;
    private initializing: boolean = false;
    private qrReceived: boolean = false;

    constructor() {
        this.client = this.createClient();
        this.setupEventHandlers();
    }

    private createClient(): Client {
        let executablePath: string | undefined;
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            executablePath = require("puppeteer").executablePath();
        } catch {
            executablePath = undefined;
        }

        return new Client({
            authStrategy: new LocalAuth({
                dataPath: "./.wwebjs_auth",
            }),
            puppeteer: {
                headless: true,
                executablePath,
                protocolTimeout: 180_000,
                args: [
                    "--no-sandbox",
                    "--disable-setuid-sandbox",
                    "--disable-dev-shm-usage",
                    "--disable-accelerated-2d-canvas",
                    "--no-first-run",
                    "--no-zygote",
                    "--disable-gpu",
                    "--disable-extensions",
                    "--disable-background-networking",
                    "--disable-background-timer-throttling",
                    "--disable-backgrounding-occluded-windows",
                    "--disable-renderer-backgrounding",
                    "--disable-features=TranslateUI",
                    "--disable-ipc-flooding-protection",
                    "--mute-audio",
                    "--hide-scrollbars",
                ],
            },
        });
    }

    private setupEventHandlers(): void {
        this.client.on("qr", (qr) => {
            this.qrReceived = true;
            logger.info("WhatsApp QR code received. Scan with your phone:");
            console.log("");
            qrcode.generate(qr, { small: true });
            console.log("");
        });

        this.client.on("authenticated", () => {
            logger.info("WhatsApp authenticated successfully");
        });

        this.client.on("auth_failure", (msg) => {
            logger.error("WhatsApp authentication failed", { error: msg });
            this.isReady = false;
        });

        this.client.on("disconnected", (reason) => {
            logger.warn("WhatsApp client disconnected", { reason });
            this.isReady = false;
        });

        this.client.on("change_state", (state) => {
            logger.info("WhatsApp state changed", { state });
        });
    }

    async initialize(maxAttempts = 3): Promise<void> {
        if (this.initializing) {
            throw new Error("WhatsApp initialization already in progress");
        }

        this.initializing = true;
        let lastError: unknown;

        try {
            for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                try {
                    logger.info(
                        `WhatsApp initialize attempt ${attempt}/${maxAttempts}`
                    );
                    this.qrReceived = false;
                    await this.initializeOnce();
                    return;
                } catch (error: unknown) {
                    lastError = error;
                    this.isReady = false;
                    logger.error("WhatsApp initialize attempt failed", {
                        attempt,
                        error: errorMessage(error),
                    });

                    await this.safeDestroy();
                    this.client = this.createClient();
                    this.setupEventHandlers();

                    if (attempt < maxAttempts) {
                        const backoff = attempt * 5_000;
                        logger.info(`Retrying WhatsApp init in ${backoff}ms...`);
                        await sleep(backoff);
                    }
                }
            }

            throw lastError instanceof Error
                ? lastError
                : new Error(errorMessage(lastError));
        } finally {
            this.initializing = false;
        }
    }

    private async initializeOnce(): Promise<void> {
        return new Promise((resolve, reject) => {
            let settled = false;

            const timeout = setTimeout(() => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(
                    new Error(
                        `WhatsApp initialization timed out after ${INIT_TIMEOUT_MS / 1000} seconds`
                    )
                );
            }, INIT_TIMEOUT_MS);

            const onReady = async () => {
                if (settled) return;
                logger.info("WhatsApp client is ready");
                this.isReady = true;

                try {
                    await sleep(POST_READY_WAIT_MS);
                    await this.resolveTargetGroup();
                    if (settled) return;
                    settled = true;
                    cleanup();
                    resolve();
                } catch (error) {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    reject(error);
                }
            };

            const onAuthFailure = (msg: string) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(new Error(`WhatsApp authentication failed: ${msg}`));
            };

            const cleanup = () => {
                clearTimeout(timeout);
                this.client.off("ready", onReady);
                this.client.off("auth_failure", onAuthFailure);
            };

            this.client.on("ready", onReady);
            this.client.on("auth_failure", onAuthFailure);

            this.client.initialize().catch((err) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(err);
            });
        });
    }

    private getPupPage(): any {
        const page = (this.client as any).pupPage;
        if (!page) {
            throw new Error("WhatsApp puppeteer page is not available yet");
        }
        return page;
    }

    /**
     * Prefer configured group ID. Name-based getChats() is currently broken in
     * whatsapp-web.js against latest WA Web (IndexedDB DataError / minified "r").
     */
    private async resolveTargetGroup(): Promise<void> {
        const configuredId = (config.whatsapp.groupId || "").trim();
        const targetName = config.whatsapp.groupName.toLowerCase().trim();

        if (configuredId) {
            this.targetGroupId = configuredId;
            logger.info(
                `Using configured WhatsApp group id: ${configuredId} (name setting: "${config.whatsapp.groupName}")`
            );

            // Best-effort validation via getChatById; do not fail init if this path is flaky.
            try {
                const chat = await this.client.getChatById(configuredId);
                const name = (chat as any)?.name || "(unknown)";
                logger.info(`Validated WhatsApp group via id: "${name}" (${configuredId})`);
            } catch (error: unknown) {
                logger.warn(
                    "Could not validate group id via getChatById; will still attempt sends with configured id",
                    { error: errorMessage(error), groupId: configuredId }
                );
            }
            return;
        }

        // Fallback: try lightweight collection listing without getChatModel mapping.
        logger.info(
            "WHATSAPP_GROUP_ID not set; attempting lightweight group discovery by name"
        );

        const page = this.getPupPage();
        let groups: Array<{ id: string; name: string }> = [];

        for (let attempt = 1; attempt <= 6; attempt++) {
            try {
                groups = await page.evaluate(`(() => {
                    try {
                        const chats = window.require('WAWebCollections').Chat.getModelsArray();
                        return chats
                          .filter(c => c && (c.isGroup || String(c.id && c.id._serialized || '').endsWith('@g.us')))
                          .map(c => ({
                            id: c.id && c.id._serialized ? c.id._serialized : '',
                            name: (c.name || c.formattedTitle || (c.contact && c.contact.name) || '').toString()
                          }))
                          .filter(g => g.id && g.name);
                    } catch (e) {
                        return [];
                    }
                })()`);

                if (!groups.length) {
                    // last resort: official API (known flaky)
                    try {
                        const chats = await this.client.getChats();
                        groups = chats
                            .filter((c) => c.isGroup)
                            .map((c) => ({ id: c.id._serialized, name: c.name || "" }))
                            .filter((g) => g.name);
                    } catch (error: unknown) {
                        logger.warn("client.getChats failed", {
                            attempt,
                            error: errorMessage(error),
                        });
                    }
                }

                const hit =
                    groups.find((g) => g.name.toLowerCase().trim() === targetName) ||
                    groups.find((g) => g.name.toLowerCase().includes(targetName));

                if (hit) {
                    this.targetGroupId = hit.id;
                    logger.info(
                        `Found target WhatsApp group: "${hit.name}" (${this.targetGroupId})`
                    );
                    logger.info(
                        "Tip: set WHATSAPP_GROUP_ID in .env to skip name lookup on future starts"
                    );
                    return;
                }

                logger.warn("Target group not listed yet", {
                    attempt,
                    loadedGroups: groups.map((g) => g.name).slice(0, 30),
                });
            } catch (error: unknown) {
                logger.warn("Group discovery attempt failed", {
                    attempt,
                    error: errorMessage(error),
                });
            }

            await sleep(3000 * attempt);
        }

        if (groups.length) {
            logger.error(
                `Target WhatsApp group "${config.whatsapp.groupName}" not found.`
            );
            logger.info("Available groups:", {
                groups: groups.map((g) => g.name),
            });
        }

        throw new Error(
            `WhatsApp group "${config.whatsapp.groupName}" not found. Set WHATSAPP_GROUP_ID in .env to the full id (e.g. 1203...@g.us).`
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
        } catch (error: unknown) {
            logger.error("Failed to send WhatsApp message", {
                error: errorMessage(error),
            });
            throw error;
        }
    }

    private async safeDestroy(): Promise<void> {
        try {
            await this.client.destroy();
        } catch (error: unknown) {
            logger.warn("Error while destroying WhatsApp client", {
                error: errorMessage(error),
            });
        }
    }

    async disconnect(): Promise<void> {
        this.isReady = false;
        await this.safeDestroy();
        logger.info("WhatsApp client disconnected");
    }
}
