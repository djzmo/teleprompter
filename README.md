# 📢 Teleprompter

**Telegram → WhatsApp Message Bridge**

Continuously listens to messages from multiple Telegram channels/groups (as a user account) and forwards them to a WhatsApp group.

## Features

- 🔄 **Real-time forwarding** — Messages are forwarded as soon as they arrive
- 📸 **Media support** — Photos, videos, and documents are forwarded with captions
- 📢 **Source tagging** — Optionally includes the source channel name in forwarded messages
- 💾 **Session persistence** — Both Telegram and WhatsApp sessions are saved locally, so you only need to authenticate once
- 📝 **Logging** — Console + file logging with configurable log levels
- 🛡️ **Graceful shutdown** — Clean disconnection on Ctrl+C

## Prerequisites

- **Node.js** 18 or higher
- A **Telegram account** with API credentials from [my.telegram.org](https://my.telegram.org/apps)
- A **WhatsApp account** that can scan a QR code

## Setup

### 1. Clone and install dependencies

```bash
npm install
```

### 2. Get Telegram API credentials

1. Visit [https://my.telegram.org/apps](https://my.telegram.org/apps)
2. Log in with your phone number
3. Create a new application (if you haven't already)
4. Note down the **API ID** and **API Hash**

### 3. Configure environment variables

```bash
cp .env.example .env
```

Edit `.env` with your settings:

```env
# Telegram
TELEGRAM_API_ID=12345678
TELEGRAM_API_HASH=your_api_hash_here
TELEGRAM_PHONE_NUMBER=+628123456789
TELEGRAM_CHANNELS=channel_username1,channel_username2

# WhatsApp
WHATSAPP_GROUP_NAME=My Target Group

# Options
INCLUDE_SOURCE_CHANNEL=true
FORWARD_MEDIA=true
LOG_LEVEL=info
```

#### Finding Telegram Channel identifiers

- **Username**: Use the channel's username without `@` (e.g., `duaborneo` for `@duaborneo`)
- **Numeric ID**: For private channels, you can use the numeric chat ID (e.g., `-1001234567890`). You can find this using Telegram Web or bots like `@userinfobot`

#### Finding WhatsApp Group Name

The `WHATSAPP_GROUP_NAME` must match the **exact group name** as it appears in WhatsApp (case-insensitive).

### 4. Run the app

```bash
# Development (with TypeScript)
npm run dev

# Production
npm run build
npm start
```

### 5. First-time authentication

On the first run:

1. **WhatsApp**: A QR code will appear in your terminal. Scan it with your WhatsApp mobile app (Settings → Linked Devices → Link a Device).
2. **Telegram**: You'll be prompted to enter the verification code sent to your Telegram account.

Both sessions are saved locally, so you won't need to re-authenticate on subsequent runs.

## Configuration Reference

| Variable | Required | Default | Description |
|---|---|---|---|
| `TELEGRAM_API_ID` | ✅ | — | Telegram API ID from my.telegram.org |
| `TELEGRAM_API_HASH` | ✅ | — | Telegram API Hash from my.telegram.org |
| `TELEGRAM_PHONE_NUMBER` | ✅ | — | Your phone number in international format |
| `TELEGRAM_CHANNELS` | ✅ | — | Comma-separated channel usernames or IDs |
| `WHATSAPP_GROUP_NAME` | ✅ | — | Exact name of the target WhatsApp group |
| `LOG_LEVEL` | ❌ | `info` | Log level: `error`, `warn`, `info`, `debug` |
| `INCLUDE_SOURCE_CHANNEL` | ❌ | `true` | Include source channel name in messages |
| `FORWARD_MEDIA` | ❌ | `true` | Forward media files (photos, docs, etc.) |

## Architecture

```
┌─────────────────────┐     ┌──────────────────┐     ┌─────────────────────┐
│  Telegram Channels  │────▶│   Teleprompter   │────▶│  WhatsApp Group     │
│  (GramJS/MTProto)   │     │   Message Bridge  │     │  (whatsapp-web.js)  │
└─────────────────────┘     └──────────────────┘     └─────────────────────┘
```

- **Telegram side**: Uses GramJS with MTProto protocol to connect as a user account and listen for new messages in specified channels
- **WhatsApp side**: Uses whatsapp-web.js (Puppeteer-based) to automate WhatsApp Web and send messages to the target group

## Troubleshooting

### "WhatsApp group not found"
- Make sure the group name in `.env` exactly matches what you see in WhatsApp
- You must be a member of the group
- The app will list available groups when this error occurs

### "No channels could be resolved"
- Verify channel usernames are correct (without `@`)
- For private channels, you must be a member
- Try using the numeric Chat ID instead

### WhatsApp keeps disconnecting
- Make sure your phone has a stable internet connection
- Don't log out from WhatsApp Web on your phone
- Delete `.wwebjs_auth/` and re-authenticate if issues persist

## License

ISC
