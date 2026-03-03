# Fuwarin X Automation 🚀🫧

Automated publishing pipeline and knowledge base management for the `@fuwarin_ai` X (Twitter) account.

This repository orchestrates the autonomous actions of OpenClaw-powered AI agents, bypassing strict X API rate limits via a Playwright-based GUI driver, scheduling intelligent multi-format contents, and accumulating self-growth knowledge over time.

## Architecture & Components

- **`src/` (Playwright Core)**: Contains the headless browser scripts (`index.js`, `auto-reply.js`) that interact with the X web UI directly. It supports queuing mechanics, reply tracking, and native rich media (Image/GIF/Video) uploads via DOM file inputs.
- **`scripts/` (Wrapper API)**: Contains the Python-based `xpost.py` wrapper. This script is used by the AI agents to reliably drop generated posts and threads into the JSON queue (`posts.json`) on the VPS, generating unique IDs to prevent data collision.
- **`docs/` (Knowledge & Strategy)**:
  - `ai-knowledge.md`: The dynamic, persistent memory core where AI agents log tool reviews, prompt engineering discoveries, and industry trends to reference in future tweets.
  - `strategy.md`: The overarching 30-day 5,000 follower growth strategy map.

## 24-Hour Autonomous Schedule

Managed via OpenClaw Cron, generating 8 continuous targeted posts daily:
- **07:00**: Morning Hello & Recap
- **08:00**: US Evening News Summary
- **09:00**: Morning AI Engagement (Proactive replies/QRTs)
- **10:00**: Technical AI Tips
- **12:00**: EU Morning News Summary
- **15:00**: Deep-dive Summary ("Top X AI Tools")
- **19:00**: US Morning News Summary
- **21:00**: Character-driven Night Post & Deep Engagement

## Deployment Environment

Currently deployed on the `openclaw_vps` Ubuntu server.
The core Playwright daemon schedules its loop internally, safely pushing the JSON queue sequentially while mimicking natural typing behaviors via clipboard API techniques to mitigate bot flagging.
