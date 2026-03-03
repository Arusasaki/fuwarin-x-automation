import { GoogleGenerativeAI } from '@google/generative-ai';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ─── Config ─────────────────────────────────────────
const REPLIED_IDS_FILE = path.join(__dirname, 'replied-ids.json');
const MAX_REPLIES_PER_HOUR = parseInt(process.env.MAX_REPLIES_PER_HOUR || '5');
const REPLY_DELAY_MIN = 15000;  // 15s min delay
const REPLY_DELAY_MAX = 45000;  // 45s max delay

// ─── Logger ─────────────────────────────────────────
function log(level, msg) {
    const ts = new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
    const prefix = { info: 'ℹ️', success: '✅', error: '❌', warn: '⚠️', reply: '💬' }[level] || '📌';
    console.log(`[${ts}] ${prefix} ${msg}`);
}

// ─── Gemini AI Setup ────────────────────────────────
function createGeminiModel() {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
        throw new Error('GEMINI_API_KEY not set in .env');
    }
    const genAI = new GoogleGenerativeAI(apiKey);
    return genAI.getGenerativeModel({ model: 'gemini-2.0-flash-lite' });
}

const SYSTEM_PROMPT = `You are the community manager for @free_rewards_tg, a Telegram Mini App where users earn points through daily tasks, watch ads, and enter free crypto raffles (USDT, Telegram Stars). The app is built on the TON blockchain.

RULES:
- Keep replies SHORT: 1-2 sentences max
- Be friendly, casual, and genuine — like a real person, NOT a corporate account
- Match the language of the person you're replying to (English or Japanese)
- NEVER promise specific earnings amounts
- NEVER use emojis excessively (max 1-2 per reply)
- If someone is skeptical, acknowledge it honestly — say something like "totally get the skepticism" and invite them to check it out themselves
- If someone is positive, thank them and keep the energy going
- If someone asks a question, answer directly and concisely
- If someone is negative/trolling, respond politely once or suggest they try it themselves, never argue
- When naturally relevant, you can mention the Telegram bot link: t.me/ton_point_bot
- DO NOT start every reply with the same phrase — vary your responses
- Never say "I'm an AI" or "as an AI"
- Do NOT use hashtags in replies

EXAMPLES OF GOOD REPLIES:
- "Yeah it's real! Check our pinned post for past winners 🏆"
- "Glad you're enjoying it! What's your favorite way to earn?"
- "Fair question — we've paid out to 50+ winners so far. Happy to show receipts 📸"
- "まじで当たるよ！先週も当選者出てる 🎉"

EXAMPLES OF BAD REPLIES (DO NOT DO):
- "Thank you for your interest! We at Free Rewards are committed to..." (too corporate)
- "🚀🚀🚀 Join now! 💰💰💰 #FreeCrypto #Airdrop" (too spammy)
- "I'll look into that for you" (vague, unhelpful)`;

// ─── Replied IDs Tracking ───────────────────────────
function loadRepliedIds() {
    try {
        if (fs.existsSync(REPLIED_IDS_FILE)) {
            return JSON.parse(fs.readFileSync(REPLIED_IDS_FILE, 'utf-8'));
        }
    } catch (e) { /* ignore */ }
    return { ids: [], hourlyCount: 0, lastHourReset: Date.now() };
}

function saveRepliedIds(data) {
    fs.writeFileSync(REPLIED_IDS_FILE, JSON.stringify(data, null, 2));
}

function isAlreadyReplied(data, notifId) {
    return data.ids.includes(notifId);
}

function markReplied(data, notifId) {
    data.ids.push(notifId);
    data.hourlyCount++;
    // Keep only last 500 IDs to prevent file bloat
    if (data.ids.length > 500) {
        data.ids = data.ids.slice(-500);
    }
}

function checkRateLimit(data) {
    const now = Date.now();
    // Reset hourly counter if more than 1 hour has passed
    if (now - data.lastHourReset > 3600000) {
        data.hourlyCount = 0;
        data.lastHourReset = now;
    }
    return data.hourlyCount < MAX_REPLIES_PER_HOUR;
}

// ─── Notification Scraping ──────────────────────────
async function scrapeNotifications(page) {
    log('info', 'Checking notifications for new replies...');

    await page.goto('https://x.com/notifications/mentions', {
        waitUntil: 'domcontentloaded',
        timeout: 20000,
    });
    await page.waitForTimeout(4000);

    // Scrape notification entries — each mention/reply appears as an article
    const notifications = await page.evaluate(() => {
        const articles = document.querySelectorAll('article[data-testid="tweet"]');
        const results = [];

        for (const article of articles) {
            try {
                // Get the tweet text
                const tweetText = article.querySelector('[data-testid="tweetText"]');
                const text = tweetText ? tweetText.innerText.trim() : '';

                // Get the author
                const userLinks = article.querySelectorAll('a[href*="/"]');
                let author = '';
                let displayName = '';
                for (const link of userLinks) {
                    const href = link.getAttribute('href');
                    if (href && href.match(/^\/[a-zA-Z0-9_]+$/) && href !== '/') {
                        author = href.replace('/', '');
                        displayName = link.innerText.trim();
                        break;
                    }
                }

                // Get the tweet URL (status link)
                const statusLinks = article.querySelectorAll('a[href*="/status/"]');
                let tweetUrl = '';
                for (const link of statusLinks) {
                    const href = link.getAttribute('href');
                    if (href && href.includes('/status/')) {
                        tweetUrl = href;
                        break;
                    }
                }

                // Get the time
                const timeEl = article.querySelector('time');
                const timestamp = timeEl ? timeEl.getAttribute('datetime') : '';

                // Extract notification ID from tweet URL
                const tweetId = tweetUrl.match(/\/status\/(\d+)/)?.[1] || '';

                if (text && author && tweetId) {
                    results.push({
                        id: tweetId,
                        author,
                        displayName,
                        text,
                        tweetUrl: `https://x.com${tweetUrl}`,
                        timestamp,
                    });
                }
            } catch (e) {
                // Skip malformed entries
            }
        }

        return results.slice(0, 10); // Process max 10 at a time
    });

    log('info', `Found ${notifications.length} mentions/replies`);
    return notifications;
}

// ─── Context Extraction ─────────────────────────────
async function getOriginalTweetContext(page, notification) {
    // Navigate to the tweet to see the full conversation thread
    try {
        await page.goto(notification.tweetUrl, {
            waitUntil: 'domcontentloaded',
            timeout: 15000,
        });
        await page.waitForTimeout(3000);

        // Get the conversation context — look for our original tweet above the reply
        const context = await page.evaluate((myUsername) => {
            const articles = document.querySelectorAll('article[data-testid="tweet"]');
            let ourTweet = '';
            let replyTweet = '';

            for (const article of articles) {
                const textEl = article.querySelector('[data-testid="tweetText"]');
                const text = textEl ? textEl.innerText.trim() : '';
                const links = article.querySelectorAll('a[href*="/"]');

                let isOurs = false;
                for (const link of links) {
                    if (link.getAttribute('href') === `/${myUsername}`) {
                        isOurs = true;
                        break;
                    }
                }

                if (isOurs && !ourTweet) {
                    ourTweet = text;
                } else if (!isOurs && ourTweet) {
                    replyTweet = text;
                    break;
                }
            }

            return { ourTweet, replyTweet };
        }, process.env.TWITTER_USERNAME);

        return context;
    } catch (e) {
        log('warn', `Could not get context: ${e.message}`);
        return { ourTweet: '', replyTweet: notification.text };
    }
}

// ─── AI Reply Generation ────────────────────────────
async function generateReply(model, notification, context) {
    const prompt = `Someone replied to our tweet on X (Twitter). Generate a reply.

OUR ORIGINAL TWEET:
${context.ourTweet || '(couldn\'t retrieve)'}

THEIR REPLY:
@${notification.author}: "${notification.text}"

Generate a natural, contextual reply. Follow all system instructions. Reply ONLY with the reply text, nothing else.`;

    try {
        const result = await model.generateContent({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
            generationConfig: {
                maxOutputTokens: 280, // Keep it tweet-length
                temperature: 0.8,     // Creative but not wild
            },
        });

        let reply = result.response.text().trim();

        // Clean up: remove quotes if the model wrapped the reply
        reply = reply.replace(/^["']|["']$/g, '');
        // Remove any accidental @mention of ourselves
        reply = reply.replace(new RegExp(`@${process.env.TWITTER_USERNAME}\\s*`, 'gi'), '');

        return reply;
    } catch (e) {
        log('error', `Gemini error: ${e.message}`);
        return null;
    }
}

// ─── Reply Posting ──────────────────────────────────
async function postReplyToNotification(page, tweetUrl, replyText) {
    // Navigate to the tweet we want to reply to
    await page.goto(tweetUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 15000,
    });
    await page.waitForTimeout(3000);

    // Find the reply box
    const replyBox = page.locator('[data-testid="tweetTextarea_0"]').first();
    await replyBox.waitFor({ state: 'visible', timeout: 10000 });
    await replyBox.click();
    await page.waitForTimeout(500);

    // Type the reply using keyboard (for proper DOM event triggering)
    await page.keyboard.type(replyText, { delay: 15 });
    await page.waitForTimeout(1500);

    // Find and click the reply/post button
    let replyBtn = page.locator('[data-testid="tweetButtonInline"]').first();
    let isVisible = await replyBtn.isVisible().catch(() => false);

    if (!isVisible) {
        replyBtn = page.locator('[data-testid="tweetButton"]').first();
        isVisible = await replyBtn.isVisible().catch(() => false);
    }

    if (!isVisible) {
        replyBtn = page.locator('button:has-text("Reply"), button:has-text("返信")').first();
    }

    await replyBtn.waitFor({ state: 'visible', timeout: 10000 });
    await replyBtn.click();
    await page.waitForTimeout(3000);
}

// ─── Main: Process Replies ──────────────────────────
export async function processReplies(page, dryRun = false) {
    const repliedData = loadRepliedIds();
    let model;

    try {
        model = createGeminiModel();
    } catch (e) {
        log('error', e.message);
        return { processed: 0, replied: 0 };
    }

    // Check rate limit
    if (!checkRateLimit(repliedData)) {
        log('warn', `Rate limit reached (${MAX_REPLIES_PER_HOUR}/hour). Skipping.`);
        return { processed: 0, replied: 0 };
    }

    // Scrape notifications
    const notifications = await scrapeNotifications(page);

    let processed = 0;
    let replied = 0;

    for (const notif of notifications) {
        // Skip own tweets
        if (notif.author.toLowerCase() === process.env.TWITTER_USERNAME.toLowerCase()) {
            continue;
        }

        // Skip already replied
        if (isAlreadyReplied(repliedData, notif.id)) {
            continue;
        }

        // Check rate limit again (may have hit limit during this batch)
        if (!checkRateLimit(repliedData)) {
            log('warn', 'Rate limit reached mid-batch. Stopping.');
            break;
        }

        processed++;
        log('reply', `Processing reply from @${notif.author}: "${notif.text.substring(0, 60)}..."`);

        // Get context
        const context = await getOriginalTweetContext(page, notif);

        // Generate AI reply
        const replyText = await generateReply(model, notif, context);

        if (!replyText) {
            log('warn', `Could not generate reply for @${notif.author}. Skipping.`);
            markReplied(repliedData, notif.id); // Mark to avoid retrying
            continue;
        }

        log('reply', `Generated: "${replyText}"`);

        if (dryRun) {
            log('warn', `[DRY RUN] Would reply to @${notif.author}: "${replyText}"`);
        } else {
            try {
                await postReplyToNotification(page, notif.tweetUrl, replyText);
                log('success', `Replied to @${notif.author}!`);
                replied++;
            } catch (e) {
                log('error', `Failed to post reply: ${e.message}`);
            }
        }

        // Mark as replied (even in dry run to prevent re-processing)
        markReplied(repliedData, notif.id);
        saveRepliedIds(repliedData);

        // Random delay between replies (anti-detection)
        if (processed < notifications.length) {
            const delay = REPLY_DELAY_MIN + Math.random() * (REPLY_DELAY_MAX - REPLY_DELAY_MIN);
            log('info', `Waiting ${(delay / 1000).toFixed(0)}s before next reply...`);
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }

    saveRepliedIds(repliedData);
    log('success', `Reply cycle complete: ${processed} processed, ${replied} replied`);
    return { processed, replied };
}
