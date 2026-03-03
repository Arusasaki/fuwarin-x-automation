import { GoogleGenerativeAI } from '@google/generative-ai';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ─── Config ─────────────────────────────────────────
const POSTS_FILE = path.join(__dirname, process.env.POST_QUEUE_FILE || 'posts.json');
const HISTORY_FILE = path.join(__dirname, 'post-history.json');

// ─── Logger ─────────────────────────────────────────
function log(level, msg) {
    const ts = new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
    const prefix = { info: 'ℹ️', success: '✅', error: '❌', warn: '⚠️', ai: '🤖' }[level] || '📌';
    console.log(`[${ts}] ${prefix} ${msg}`);
}

// ─── Post History (prevents duplicate topics) ───────
function loadHistory() {
    try {
        if (fs.existsSync(HISTORY_FILE)) {
            return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf-8'));
        }
    } catch (e) { /* ignore */ }
    return { posts: [], lastGenerated: null };
}

function saveHistory(history) {
    // Keep only last 50 entries
    if (history.posts.length > 50) {
        history.posts = history.posts.slice(-50);
    }
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(history, null, 2));
}

// ─── Content Strategy System Prompt ─────────────────
const SYSTEM_PROMPT = `You are a social media content strategist for @free_rewards_tg — a Telegram Mini App where users earn points through daily tasks, watch ads, complete offerwalls, and enter free crypto raffles (USDT, Telegram Stars). Built on TON blockchain.

YOUR JOB: Generate ONE tweet to post. Follow these content marketing principles:

CONTENT TYPES (rotate between these):
1. **Social Proof** — Share user wins, milestone stats, raffle results
2. **Engagement** — Ask questions, create polls, spark discussion
3. **Education** — Explain features, tips, how-to content
4. **FOMO/Urgency** — Active raffle alerts, limited time opportunities
5. **Storytelling** — User testimonials, before/after, use cases
6. **Listicle** — "3 ways to earn...", "Top 5 reasons...", numbered tips
7. **Humor/Relatable** — Memes, relatable crypto/reward app humor

RULES:
- Max 280 characters per tweet
- Use 1-2 emojis per tweet (never more)
- Include 1-2 relevant hashtags at the END (from: #FreeCrypto #Telegram #TON #USDT #CryptoRewards #TelegramStars #Earn)
- Write in ENGLISH (our main audience is global)
- Sound like a real person, NOT a brand
- Never say "I'm an AI" or sound like chatGPT
- Vary your hooks — don't start every tweet the same way
- Be specific with numbers when possible (even if approximate)
- Never make false promises about earnings
- Keep it authentic — skepticism is fine, overhype is not

CTA (Call to Action):
Every post should have a natural CTA pointing to the bot.
Format the CTA as a SEPARATE line at the end:

🔗 Try it: t.me/ton_point_bot

OUTPUT FORMAT:
Return ONLY the tweet text. No explanations, no labels, no quotes around it.`;

// ─── Gemini AI Post Generator ───────────────────────
export async function generatePost() {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
        throw new Error('GEMINI_API_KEY not set in .env');
    }

    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel({ model: 'gemini-2.0-flash-lite' });

    const history = loadHistory();

    // Build context about what was recently posted (to avoid repetition)
    const recentTopics = history.posts.slice(-10).map(p => `- ${p.summary}`).join('\n');

    const prompt = `Generate a new tweet for @free_rewards_tg.

${recentTopics ? `RECENTLY POSTED (do NOT repeat these topics or similar angles):
${recentTopics}

` : ''}Pick a DIFFERENT content type and angle from what was recently used. Be creative and vary the format.

Generate ONE tweet now.`;

    try {
        const result = await model.generateContent({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
            generationConfig: {
                maxOutputTokens: 280,
                temperature: 0.9, // High creativity for variety
            },
        });

        let tweet = result.response.text().trim();

        // Clean up: remove wrapping quotes if present
        tweet = tweet.replace(/^["']|["']$/g, '');

        // Validate length
        if (tweet.length > 280) {
            log('warn', `Generated tweet too long (${tweet.length} chars), truncating...`);
            // Try to cut at last sentence before 280
            tweet = tweet.substring(0, 277) + '...';
        }

        if (tweet.length < 20) {
            log('error', 'Generated tweet too short, discarding');
            return null;
        }

        // Generate a short summary for history tracking
        const summaryResult = await model.generateContent({
            contents: [{ role: 'user', parts: [{ text: `Summarize this tweet in max 10 words: "${tweet}"` }] }],
            generationConfig: { maxOutputTokens: 30, temperature: 0.1 },
        });
        const summary = summaryResult.response.text().trim();

        // Save to history
        history.posts.push({
            summary,
            timestamp: new Date().toISOString(),
        });
        history.lastGenerated = new Date().toISOString();
        saveHistory(history);

        log('ai', `Generated tweet (${tweet.length} chars): "${tweet.substring(0, 60)}..."`);
        return tweet;
    } catch (e) {
        log('error', `Gemini post generation failed: ${e.message}`);
        return null;
    }
}

// ─── Get Next Post (queue or AI-generated) ──────────
export function getNextQueuedPost() {
    try {
        const posts = JSON.parse(fs.readFileSync(POSTS_FILE, 'utf-8'));
        const next = posts.find(p => !p.posted && p.status !== 'posted');
        return next || null;
    } catch (e) {
        return null;
    }
}

export function hasQueuedPosts() {
    const next = getNextQueuedPost();
    return next !== null;
}
