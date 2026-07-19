import { config } from "./config";
import logger from "./logger";
import { TelegramListener } from "./telegram";
import { WhatsAppForwarder } from "./whatsapp";

async function main() {
    logger.info("===========================================");
    logger.info("  Teleprompter - Telegram → WhatsApp Bridge");
    logger.info("===========================================");
    logger.info(`Monitoring ${config.telegram.channels.length} Telegram channel(s)`);
    logger.info(`Forwarding to WhatsApp group: "${config.whatsapp.groupName}"`);
    logger.info(`Media forwarding: ${config.general.forwardMedia ? "enabled" : "disabled"}`);
    logger.info(`Source channel tag: ${config.general.includeSourceChannel ? "enabled" : "disabled"}`);
    logger.info("-------------------------------------------");

    const telegram = new TelegramListener();
    const whatsapp = new WhatsAppForwarder();

    // Graceful shutdown
    const shutdown = async (signal: string) => {
        logger.info(`Received ${signal}, shutting down gracefully...`);
        try {
            await telegram.disconnect();
            await whatsapp.disconnect();
        } catch (err: any) {
            logger.error("Error during shutdown", { error: err.message });
        }
        process.exit(0);
    };

    process.on("SIGINT", () => {
        void shutdown("SIGINT");
    });
    process.on("SIGTERM", () => {
        void shutdown("SIGTERM");
    });

    // Prevent hard crashes from unhandled WhatsApp/Puppeteer noise when possible.
    process.on("unhandledRejection", (reason: any) => {
        logger.error("Unhandled promise rejection", {
            error: reason?.message || String(reason),
            stack: reason?.stack,
        });
    });

    try {
        // Step 1: Initialize WhatsApp (shows QR code)
        logger.info("[Step 1/3] Initializing WhatsApp client...");
        logger.info("You may need to scan a QR code with your WhatsApp mobile app.");
        await whatsapp.initialize();
        logger.info("WhatsApp client ready ✓");

        // Step 2: Initialize Telegram
        logger.info("[Step 2/3] Initializing Telegram client...");
        logger.info("You may need to enter a verification code sent to your Telegram.");
        await telegram.initialize();
        logger.info("Telegram client ready ✓");

        // Step 3: Set up the message bridge
        logger.info("[Step 3/3] Setting up message bridge...");

        let forwardedCount = 0;
        let errorCount = 0;

        telegram.onMessage(async (msg) => {
            // Format the message
            let formattedText = "";

            if (config.general.includeSourceChannel) {
                formattedText += `📢 *[${msg.channelName}]*\n\n`;
            }

            if (msg.text) {
                formattedText += msg.text;
            }

            // Forward to WhatsApp
            try {
                if (msg.mediaBuffer && config.general.forwardMedia) {
                    await whatsapp.sendMessage(formattedText, {
                        buffer: msg.mediaBuffer,
                        filename: msg.mediaFileName,
                        mimetype: msg.mediaMimeType,
                    });
                } else {
                    await whatsapp.sendMessage(formattedText);
                }

                forwardedCount++;
                logger.info(
                    `Messages forwarded: ${forwardedCount} | Errors: ${errorCount}`
                );
            } catch (error: any) {
                errorCount++;
                logger.error(`Failed to forward message from ${msg.channelName}`, {
                    error: error.message,
                });
            }
        });

        await telegram.startListening();

        logger.info("===========================================");
        logger.info("  Bridge is active! Listening for messages...");
        logger.info("  Press Ctrl+C to stop.");
        logger.info("===========================================");

        // Keep the process alive
        await new Promise(() => { });
    } catch (error: any) {
        logger.error("Fatal error", { error: error.message, stack: error.stack });
        try {
            await telegram.disconnect();
            await whatsapp.disconnect();
        } catch {
            // ignore cleanup errors on fatal path
        }
        process.exit(1);
    }
}

main();
