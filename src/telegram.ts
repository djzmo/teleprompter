import { TelegramClient, Api } from "telegram";
import { StringSession } from "telegram/sessions";
import { NewMessage, NewMessageEvent } from "telegram/events";
import { config } from "./config";
import logger from "./logger";
import * as fs from "fs";
import * as readline from "readline";

const SESSION_FILE = config.telegram.sessionFile;
const HEALTH_CHECK_INTERVAL_MS = 60_000; // Check connection every 60 seconds
const RECONNECT_DELAY_MS = 5_000; // Wait 5 seconds before reconnecting
const POLL_INTERVAL_MS = 15_000; // Poll every 15 seconds for new messages

export type TelegramMessageHandler = (message: {
    text: string;
    channelName: string;
    channelId: string;
    mediaBuffer?: Buffer;
    mediaFileName?: string;
    mediaMimeType?: string;
}) => Promise<void>;

interface ChannelInfo {
    inputPeer: Api.TypeInputPeer;
    entityId: string;
    fullEntity: Api.TypeEntity | null;
    name: string;
    topicId: number | null;
    lastSeenMsgId: number; // Track the last message ID we've seen per channel
}

export class TelegramListener {
    private client: TelegramClient | null = null;
    private messageHandler: TelegramMessageHandler | null = null;
    private channels: ChannelInfo[] = [];
    private monitoredEntityIds: Set<string> = new Set();
    private healthCheckTimer: ReturnType<typeof setInterval> | null = null;
    private pollTimer: ReturnType<typeof setInterval> | null = null;
    private isReconnecting: boolean = false;
    private processedMessages: Set<string> = new Set();
    private isPolling: boolean = false;

    async initialize(): Promise<void> {
        // Load existing session if available
        let sessionString = "";
        if (fs.existsSync(SESSION_FILE)) {
            sessionString = fs.readFileSync(SESSION_FILE, "utf-8").trim();
            logger.info("Loaded existing Telegram session");
        }

        const session = new StringSession(sessionString);
        this.client = new TelegramClient(session, config.telegram.apiId, config.telegram.apiHash, {
            connectionRetries: 10,
            autoReconnect: true,
            retryDelay: 3000,
            floodSleepThreshold: 60,
        });

        // Interactive login
        await this.client.start({
            phoneNumber: async () => config.telegram.phoneNumber,
            phoneCode: async () => {
                return await this.promptInput("Enter the Telegram verification code: ");
            },
            password: async () => {
                return await this.promptInput("Enter your 2FA password (if enabled): ");
            },
            onError: (err) => {
                logger.error("Telegram auth error", { error: err.message });
            },
        });

        // Save session for future use
        const savedSession = this.client.session.save() as unknown as string;
        fs.writeFileSync(SESSION_FILE, savedSession, "utf-8");
        logger.info("Telegram session saved");

        // Fetch dialogs to sync update state
        logger.info("Syncing Telegram dialogs...");
        await this.client.getDialogs({ limit: 500 });
        logger.info("Dialog sync complete");

        // Resolve channel entities and fetch initial state
        await this.resolveChannels();

        logger.info("Telegram client initialized successfully");
    }

    private async promptInput(prompt: string): Promise<string> {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
        });
        return new Promise((resolve) => {
            rl.question(prompt, (answer) => {
                rl.close();
                resolve(answer.trim());
            });
        });
    }

    private async resolveChannels(): Promise<void> {
        if (!this.client) throw new Error("Client not initialized");

        for (const channelConfig of config.telegram.channels) {
            try {
                let inputPeer: Api.TypeInputPeer;
                const channel = channelConfig.entityId;

                // Try as numeric ID first
                if (/^-?\d+$/.test(channel)) {
                    inputPeer = await this.client.getInputEntity(parseInt(channel, 10));
                } else {
                    inputPeer = await this.client.getInputEntity(channel);
                }

                const entityId = this.getEntityId(inputPeer);

                // Get full entity for name and for polling
                let fullEntity: Api.TypeEntity | null = null;
                let name = `Channel ${entityId}`;
                try {
                    fullEntity = await this.client.getEntity(inputPeer);
                    if ("title" in fullEntity) {
                        name = (fullEntity as any).title || name;
                    }
                } catch (err: any) {
                    logger.warn(`Could not get full entity for ${channel}: ${err.message}`);
                }

                // Get the latest message ID so we only forward NEW messages from this point
                let lastSeenMsgId = 0;
                try {
                    const msgs = await this.client.getMessages(fullEntity || inputPeer, { limit: 1 });
                    if (msgs.length > 0) {
                        lastSeenMsgId = msgs[0].id;
                    }
                } catch (err: any) {
                    logger.warn(`Could not get latest message for ${channel}: ${err.message}`);
                }

                const channelInfo: ChannelInfo = {
                    inputPeer,
                    entityId,
                    topicId: channelConfig.topicId,
                    fullEntity,
                    name,
                    lastSeenMsgId,
                };

                this.channels.push(channelInfo);
                this.monitoredEntityIds.add(entityId);

                logger.info(`Resolved channel: ${channelConfig.originalString} -> ${entityId} (${name})${channelConfig.topicId ? ` [Topic: ${channelConfig.topicId}]` : ""}, last msg ID: ${lastSeenMsgId}`);
            } catch (error: any) {
                logger.error(`Failed to resolve channel: ${channelConfig.originalString}`, {
                    error: error.message,
                });
            }
        }

        if (this.channels.length === 0) {
            throw new Error(
                "No channels could be resolved. Please check your TELEGRAM_CHANNELS configuration."
            );
        }

        logger.info(`Monitoring ${this.channels.length} channel(s)`);
    }

    private getEntityId(entity: Api.TypeInputPeer): string {
        if (entity instanceof Api.InputPeerChannel) {
            return `-100${entity.channelId.toString()}`;
        }
        if (entity instanceof Api.InputPeerChat) {
            return `-${entity.chatId.toString()}`;
        }
        if (entity instanceof Api.InputPeerUser) {
            return entity.userId.toString();
        }
        return "";
    }

    onMessage(handler: TelegramMessageHandler): void {
        this.messageHandler = handler;
    }

    async startListening(): Promise<void> {
        if (!this.client) throw new Error("Client not initialized");
        if (!this.messageHandler) throw new Error("No message handler set");

        const handler = this.messageHandler;

        // --- Event-based handler (works for some channels) ---
        const chatIds = Array.from(new Set(config.telegram.channels.map((ch) => {
            const id = ch.entityId;
            if (/^-?\d+$/.test(id)) {
                return parseInt(id, 10);
            }
            return id;
        })));

        logger.info(`Setting up NewMessage handler for chats: ${chatIds.join(", ")}`);

        this.client.addEventHandler(async (event: NewMessageEvent) => {
            try {
                const message = event.message;
                if (!message || !message.peerId) return;

                const chatId = this.getChatIdFromPeer(message.peerId);

                if (!chatId || !this.monitoredEntityIds.has(chatId)) {
                    return;
                }

                logger.debug(`[EVENT] Message from chatId: ${chatId}`);

                // Update lastSeenMsgId for this channel
                const ch = this.channels.find(c => c.entityId === chatId);
                if (ch && message.id > ch.lastSeenMsgId) {
                    ch.lastSeenMsgId = message.id;
                }

                await this.processMessage(message, chatId, handler);
            } catch (error: any) {
                logger.error("Error processing Telegram message", {
                    error: error.message,
                });
            }
        }, new NewMessage({ chats: chatIds }));

        // Raw update handler as fallback for event-based
        this.client.addEventHandler(async (update: Api.TypeUpdate) => {
            try {
                if (update instanceof Api.UpdateNewChannelMessage) {
                    const message = update.message;
                    if (!(message instanceof Api.Message) || !message.peerId) return;

                    const chatId = this.getChatIdFromPeer(message.peerId);
                    if (!chatId || !this.monitoredEntityIds.has(chatId)) return;

                    const deduplicationKey = `${chatId}:${message.id}`;
                    if (this.processedMessages.has(deduplicationKey)) return;

                    logger.info(`[RAW] Caught message via raw handler from chatId: ${chatId}`);

                    // Update lastSeenMsgId
                    const ch = this.channels.find(c => c.entityId === chatId);
                    if (ch && message.id > ch.lastSeenMsgId) {
                        ch.lastSeenMsgId = message.id;
                    }

                    await this.processMessage(message, chatId, handler);
                }
            } catch (error: any) {
                logger.error("Error in raw update handler", {
                    error: error.message,
                });
            }
        });

        // --- Polling-based handler (catches what events miss) ---
        this.startPolling(handler);

        // Start periodic health checks
        this.startHealthCheck();

        logger.info("Telegram listener started - waiting for messages...");
    }

    /**
     * Periodically polls each channel for new messages.
     * This catches messages that GramJS event system misses.
     */
    private startPolling(handler: TelegramMessageHandler): void {
        logger.info(`Starting message poller (every ${POLL_INTERVAL_MS / 1000}s)...`);

        this.pollTimer = setInterval(async () => {
            if (!this.client || this.isReconnecting || this.isPolling) return;

            this.isPolling = true;
            try {
                for (const channel of this.channels) {
                    try {
                        const target = channel.fullEntity || channel.inputPeer;
                        // Fetch recent messages (up to 10) to check for new ones
                        const messages = await this.client!.getMessages(target, {
                            limit: 10,
                            minId: channel.lastSeenMsgId,
                        });

                        if (messages.length === 0) continue;

                        // Sort by ID ascending so we process in order
                        const sorted = [...messages].sort((a, b) => a.id - b.id);

                        for (const msg of sorted) {
                            if (!(msg instanceof Api.Message)) continue;
                            if (msg.id <= channel.lastSeenMsgId) continue;

                            const deduplicationKey = `${channel.entityId}:${msg.id}`;
                            if (this.processedMessages.has(deduplicationKey)) {
                                // Already handled by event handler, just update lastSeenMsgId
                                if (msg.id > channel.lastSeenMsgId) {
                                    channel.lastSeenMsgId = msg.id;
                                }
                                continue;
                            }

                            logger.info(`[POLL] New message in ${channel.name} (msgId: ${msg.id})`);
                            channel.lastSeenMsgId = msg.id;
                            await this.processMessage(msg, channel.entityId, handler);
                        }
                    } catch (err: any) {
                        logger.warn(`[POLL] Error polling ${channel.name}: ${err.message}`);
                    }
                }
            } catch (err: any) {
                logger.error(`[POLL] Polling cycle error: ${err.message}`);
            } finally {
                this.isPolling = false;
            }
        }, POLL_INTERVAL_MS);
    }

    /**
     * Periodically checks if the Telegram connection is alive by calling getMe().
     * If the call fails, attempts to reconnect.
     */
    private startHealthCheck(): void {
        this.healthCheckTimer = setInterval(async () => {
            if (!this.client || this.isReconnecting) return;

            try {
                if (!this.client.connected) {
                    logger.warn("Telegram client disconnected, attempting reconnect...");
                    await this.reconnect();
                    return;
                }

                await this.client.getMe();
                logger.debug("Telegram health check OK");
            } catch (error: any) {
                logger.warn(`Telegram health check failed: ${error.message}`);
                await this.reconnect();
            }
        }, HEALTH_CHECK_INTERVAL_MS);
    }

    /**
     * Attempts to reconnect the Telegram client.
     */
    private async reconnect(): Promise<void> {
        if (this.isReconnecting || !this.client) return;

        this.isReconnecting = true;
        logger.info("Attempting to reconnect to Telegram...");

        try {
            await this.client.connect();
            const me = await this.client.getMe();
            logger.info(`Telegram reconnected successfully as ${(me as Api.User).firstName || "user"}`);
        } catch (error: any) {
            logger.error(`Telegram reconnect failed: ${error.message}`);
            logger.info(`Will retry in ${RECONNECT_DELAY_MS / 1000}s...`);

            await new Promise((resolve) => setTimeout(resolve, RECONNECT_DELAY_MS));
            this.isReconnecting = false;
            await this.reconnect();
            return;
        }

        this.isReconnecting = false;
    }

    /**
     * Processes and forwards a single Telegram message.
     * Used by the event handler, raw handler, and poller.
     */
    private async processMessage(
        message: Api.Message,
        chatId: string,
        handler: TelegramMessageHandler
    ): Promise<void> {
        // Topic filtering
        const channelsForChat = this.channels.filter(c => c.entityId === chatId);
        if (channelsForChat.length > 0) {
            const replyTo = message.replyTo as any;
            const msgTopicId = replyTo?.replyToTopId || replyTo?.replyToMsgId || null;

            // Allow if it matches any configured topic or if there's a broad channel config (topicId === null)
            const matchesTopic = channelsForChat.some(c => c.topicId === null || c.topicId === msgTopicId);
            if (!matchesTopic) {
                return; // Ignore messages from unmonitored topics
            }
        }

        // Deduplication
        const deduplicationKey = `${chatId}:${message.id}`;
        if (this.processedMessages.has(deduplicationKey)) return;
        this.processedMessages.add(deduplicationKey);

        // Auto-clean old entries after 10 minutes to prevent memory leak
        setTimeout(() => {
            this.processedMessages.delete(deduplicationKey);
        }, 10 * 60 * 1000);

        // Get channel info
        let channelName = "Unknown Channel";
        const channelInfo = this.channels.find(c => c.entityId === chatId);
        if (channelInfo) {
            channelName = channelInfo.name;
        } else {
            try {
                const chat = await message.getChat();
                if (chat && "title" in chat) {
                    channelName = (chat as any).title || channelName;
                }
            } catch {
                channelName = `Channel ${chatId}`;
            }
        }

        const text = message.text || "";

        logger.info(`New message from [${channelName}]: ${text.substring(0, 100)}${text.length > 100 ? "..." : ""}`);

        // Handle media
        let mediaBuffer: Buffer | undefined;
        let mediaFileName: string | undefined;
        let mediaMimeType: string | undefined;

        if (config.general.forwardMedia && message.media) {
            try {
                const buffer = await this.client!.downloadMedia(message.media);
                if (buffer && Buffer.isBuffer(buffer)) {
                    mediaBuffer = buffer;

                    if (message.media instanceof Api.MessageMediaDocument) {
                        const doc = message.media.document;
                        if (doc instanceof Api.Document) {
                            mediaMimeType = doc.mimeType;
                            const fileNameAttr = doc.attributes.find(
                                (attr) => attr instanceof Api.DocumentAttributeFilename
                            ) as Api.DocumentAttributeFilename | undefined;
                            mediaFileName = fileNameAttr?.fileName || `file_${Date.now()}`;
                        }
                    } else if (message.media instanceof Api.MessageMediaPhoto) {
                        mediaMimeType = "image/jpeg";
                        mediaFileName = `photo_${Date.now()}.jpg`;
                    }
                }
            } catch (err: any) {
                logger.warn(`Failed to download media: ${err.message}`);
            }
        }

        await handler({
            text,
            channelName,
            channelId: chatId,
            mediaBuffer,
            mediaFileName,
            mediaMimeType,
        });
    }

    private getChatIdFromPeer(peer: Api.TypePeer): string | null {
        if (peer instanceof Api.PeerChannel) {
            return `-100${peer.channelId.toString()}`;
        }
        if (peer instanceof Api.PeerChat) {
            return `-${peer.chatId.toString()}`;
        }
        if (peer instanceof Api.PeerUser) {
            return peer.userId.toString();
        }
        return null;
    }

    async disconnect(): Promise<void> {
        if (this.healthCheckTimer) {
            clearInterval(this.healthCheckTimer);
            this.healthCheckTimer = null;
        }
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
        if (this.client) {
            await this.client.disconnect();
            logger.info("Telegram client disconnected");
        }
    }
}
