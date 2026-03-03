import { chromium } from 'playwright';
import cron from 'node-cron';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { processReplies } from './auto-reply.js';
import { generatePost, hasQueuedPosts } from './generate-post.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '.env') });

// ─── Config ─────────────────────────────────────────
const CONFIG = {
    username: process.env.TWITTER_USERNAME,
    password: process.env.TWITTER_PASSWORD,
    email: process.env.TWITTER_EMAIL,
    cronSchedule: process.env.CRON_SCHEDULE || '0 16,20 * * *',
    replyCheckInterval: process.env.REPLY_CHECK_INTERVAL || '*/10 * * * *', // every 10 min
    postQueueFile: path.join(__dirname, process.env.POST_QUEUE_FILE || 'posts.json'),
    storageFile: path.join(__dirname, process.env.STORAGE_FILE || 'auth-storage.json'),
    dryRun: process.env.DRY_RUN === 'true',
    headless: process.env.HEADLESS !== 'false', // default true
};

// ─── Logger ─────────────────────────────────────────
function log(level, msg) {
    const ts = new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
    const prefix = { info: 'ℹ️', success: '✅', error: '❌', warn: '⚠️', post: '🐦' }[level] || '📌';
    console.log(`[${ts}] ${prefix} ${msg}`);
}

// ─── Browser Session ────────────────────────────────
async function launchBrowser() {
    return chromium.launch({
        headless: CONFIG.headless,
        args: ['--disable-blink-features=AutomationControlled'],
    });
}

async function getAuthenticatedContext(browser) {
    // Try to reuse saved auth state
    if (fs.existsSync(CONFIG.storageFile)) {
        try {
            const context = await browser.newContext({
                storageState: CONFIG.storageFile,
                userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                viewport: { width: 1280, height: 800 },
            });
            const page = await context.newPage();
            await page.goto('https://x.com/home', { waitUntil: 'domcontentloaded', timeout: 30000 });
            await page.waitForTimeout(3000);

            // Check if we're actually logged in
            const url = page.url();
            if (!url.includes('/login') && !url.includes('/i/flow')) {
                log('success', 'Logged in via saved session');
                return { context, page };
            }
            log('warn', 'Saved session expired, logging in fresh');
            await page.close();
            await context.close();
        } catch (err) {
            log('warn', `Failed to restore session: ${err.message}`);
        }
    }

    // Fresh login
    return await performLogin(browser);
}

async function performLogin(browser) {
    log('info', `Logging in as @${CONFIG.username}...`);

    const context = await browser.newContext({
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();

    try {
        // Navigate to login
        await page.goto('https://x.com/i/flow/login', { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForTimeout(3000);

        // Enter username
        const usernameInput = page.locator('input[autocomplete="username"]');
        await usernameInput.waitFor({ state: 'visible', timeout: 15000 });
        await usernameInput.fill(CONFIG.username);
        await page.waitForTimeout(500);

        // Click next
        await page.locator('button:has-text("Next"), button:has-text("次へ")').click();
        await page.waitForTimeout(2000);

        // Check if email verification step appears
        const emailInput = page.locator('input[data-testid="ocfEnterTextTextInput"]');
        const isEmailStep = await emailInput.isVisible().catch(() => false);
        if (isEmailStep && CONFIG.email) {
            log('info', 'Email verification required, entering email...');
            await emailInput.fill(CONFIG.email);
            await page.locator('button[data-testid="ocfEnterTextNextButton"]').click();
            await page.waitForTimeout(2000);
        }

        // Enter password
        const passwordInput = page.locator('input[name="password"], input[type="password"]');
        await passwordInput.waitFor({ state: 'visible', timeout: 10000 });
        await passwordInput.fill(CONFIG.password);
        await page.waitForTimeout(500);

        // Click login
        await page.locator('button[data-testid="LoginForm_Login_Button"]').click();
        await page.waitForTimeout(5000);

        // Verify login success
        const currentUrl = page.url();
        if (currentUrl.includes('/login') || currentUrl.includes('/i/flow')) {
            throw new Error('Login failed — still on login page. Check credentials or if 2FA/CAPTCHA is required.');
        }

        log('success', `Logged in as @${CONFIG.username}`);

        // Save auth state for reuse
        await context.storageState({ path: CONFIG.storageFile });
        log('info', `Auth state saved to ${CONFIG.storageFile}`);

        return { context, page };
    } catch (err) {
        await page.close();
        await context.close();
        throw err;
    }
}

// ─── Image Upload Helper ────────────────────────────
async function attachImage(page, imagePath, scope = '[role="dialog"]') {
    if (!imagePath) return;

    const fullPath = path.resolve(__dirname, imagePath);
    if (!fs.existsSync(fullPath)) {
        log('warn', `Image not found: ${fullPath}`);
        return;
    }

    log('info', `Attaching image: ${path.basename(fullPath)}`);

    // X uses a hidden file input for media uploads
    const selector = scope ? `${scope} input[type="file"]` : 'input[type="file"]';
    const fileInput = page.locator(selector).first();
    await fileInput.setInputFiles(fullPath);
    await page.waitForTimeout(5000); // Wait for upload + thumbnail preview (increased from 3s)

    log('success', 'Image attached!');
}

// ─── Tweet Posting ──────────────────────────────────
async function postTweet(page, content, imagePath = null) {
    log('post', `Posting: "${content.substring(0, 80)}..."`);

    if (CONFIG.dryRun) {
        log('warn', `[DRY RUN] Would post the above${imagePath ? ' (with image)' : ''}. Skipping.`);
        return null;
    }

    // Strategy: Use the compose dialog via /compose/post but with keyboard input
    // Fallback: If image causes button to stay disabled, retry without image
    const posted = await attemptPost(page, content, imagePath);

    if (!posted && imagePath) {
        log('warn', 'Post failed with image — retrying without image...');
        await attemptPost(page, content, null);
    }

    return null;
}

async function attemptPost(page, content, imagePath) {
    // Navigate to compose dialog
    await page.goto('https://x.com/compose/post', { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(3000);

    // Find the compose textarea in the dialog
    const tweetBox = page.locator('[role="dialog"] [data-testid="tweetTextarea_0"]').first();
    await tweetBox.waitFor({ state: 'visible', timeout: 10000 });
    await tweetBox.click();
    await page.waitForTimeout(500);

    // Strategy 1: Clipboard paste — triggers paste event which React handles natively
    log('info', 'Typing via clipboard paste...');
    await page.evaluate(async (text) => {
        const el = document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]');
        if (!el) return;
        el.focus();

        // Use the Clipboard API to simulate a paste
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', text);
        const pasteEvent = new ClipboardEvent('paste', {
            bubbles: true,
            cancelable: true,
            clipboardData: clipboardData,
        });
        el.dispatchEvent(pasteEvent);
    }, content);
    await page.waitForTimeout(2000);

    // Check if paste worked
    let buttonState = await page.evaluate(() => {
        const btn = document.querySelector('[role="dialog"] [data-testid="tweetButton"]');
        const textarea = document.querySelector('[data-testid="tweetTextarea_0"]');
        return {
            ariaDisabled: btn?.getAttribute('aria-disabled'),
            textLength: textarea?.textContent?.length || 0,
        };
    });
    log('info', `After paste: aria-disabled=${buttonState.ariaDisabled}, textLength=${buttonState.textLength}`);

    // Strategy 2: If paste didn't enable the button, try execCommand
    if (buttonState.ariaDisabled === 'true') {
        log('info', 'Paste did not enable button — trying execCommand...');

        // Clear existing text first
        await page.keyboard.press('Meta+A');
        await page.waitForTimeout(200);
        await page.keyboard.press('Backspace');
        await page.waitForTimeout(500);

        // Click the textarea again
        await tweetBox.click();
        await page.waitForTimeout(300);

        // Use document.execCommand which triggers React's input handler
        await page.evaluate((text) => {
            document.execCommand('insertText', false, text);
        }, content);
        await page.waitForTimeout(2000);

        buttonState = await page.evaluate(() => {
            const btn = document.querySelector('[role="dialog"] [data-testid="tweetButton"]');
            return { ariaDisabled: btn?.getAttribute('aria-disabled') };
        });
        log('info', `After execCommand: aria-disabled=${buttonState.ariaDisabled}`);
    }

    // Strategy 3: If still disabled, try keyboard.type as last resort
    if (buttonState.ariaDisabled === 'true') {
        log('info', 'execCommand did not enable button — trying keyboard.type...');

        await page.keyboard.press('Meta+A');
        await page.waitForTimeout(200);
        await page.keyboard.press('Backspace');
        await page.waitForTimeout(500);
        await tweetBox.click();
        await page.waitForTimeout(300);

        await page.keyboard.type(content, { delay: 10 });
        await page.waitForTimeout(2000);

        buttonState = await page.evaluate(() => {
            const btn = document.querySelector('[role="dialog"] [data-testid="tweetButton"]');
            return { ariaDisabled: btn?.getAttribute('aria-disabled') };
        });
        log('info', `After keyboard.type: aria-disabled=${buttonState.ariaDisabled}`);
    }

    // Attach image if provided (only if button is already enabled from text)
    if (imagePath) {
        await attachImage(page, imagePath, '[role="dialog"]');
        await page.waitForTimeout(3000);
    }

    // Wait for the Post button to become enabled
    const postButton = page.locator('[role="dialog"] [data-testid="tweetButton"]').first();
    try {
        await page.waitForFunction(() => {
            const btn = document.querySelector('[role="dialog"] [data-testid="tweetButton"]');
            return btn && btn.getAttribute('aria-disabled') !== 'true' && !btn.disabled;
        }, { timeout: 20000 });
        log('info', 'Post button enabled — clicking');
    } catch (e) {
        log('warn', 'Post button still disabled after 20s');

        // Debug: capture the page state
        const debugInfo = await page.evaluate(() => {
            const btn = document.querySelector('[data-testid="tweetButton"]');
            const textarea = document.querySelector('[data-testid="tweetTextarea_0"]');
            return {
                buttonExists: !!btn,
                buttonDisabled: btn?.disabled,
                buttonAriaDisabled: btn?.getAttribute('aria-disabled'),
                textareaText: textarea?.textContent?.substring(0, 80),
                url: window.location.href,
            };
        }).catch(() => 'eval-failed');
        log('info', `Debug: ${JSON.stringify(debugInfo)}`);

        return false;
    }

    await postButton.click({ force: true });
    await page.waitForTimeout(5000);

    // Verify tweet was posted (dialog should close)
    const dialogStillOpen = await page.locator('[role="dialog"] [data-testid="tweetTextarea_0"]').isVisible().catch(() => false);
    if (dialogStillOpen) {
        log('warn', 'Compose dialog still open — tweet may not have posted');
        return false;
    }

    log('success', `Tweet posted${imagePath ? ' (with image)' : ''}!`);
    return true;
}

async function postReply(page, content, tweetUrl) {
    if (!tweetUrl || CONFIG.dryRun) return;

    log('info', 'Posting reply with link...');
    await page.waitForTimeout(3000 + Math.random() * 3000);

    // Navigate to the tweet
    await page.goto(tweetUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(3000);

    await postReplyOnTweet(page, content);
    log('success', 'Reply posted!');
}

// ─── Reply Posting Helper ───────────────────────────
async function postReplyOnTweet(page, content, imagePath = null) {
    // On a tweet detail page, the reply box is at the bottom
    // Click the textarea, type text (keyboard for DOM events), then click Reply

    const replyBox = page.locator('[data-testid="tweetTextarea_0"]').first();
    await replyBox.waitFor({ state: 'visible', timeout: 15000 });
    await replyBox.click();
    await page.waitForTimeout(1000);

    // Use keyboard typing — triggers proper events that enable the button
    await page.keyboard.type(content, { delay: 10 });
    await page.waitForTimeout(1500);

    // Attach image if provided (reply images use page-level scope, not dialog)
    if (imagePath) {
        await attachImage(page, imagePath, '');
    }

    // Try tweetButtonInline first (reply context), then tweetButton, then text-based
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
    await page.waitForTimeout(4000);
}

// ─── Post Queue Management ──────────────────────────
function loadPosts() {
    if (!fs.existsSync(CONFIG.postQueueFile)) {
        log('error', `Post queue file not found: ${CONFIG.postQueueFile}`);
        return [];
    }
    return JSON.parse(fs.readFileSync(CONFIG.postQueueFile, 'utf-8'));
}

function savePosts(posts) {
    fs.writeFileSync(CONFIG.postQueueFile, JSON.stringify(posts, null, 2));
}

function getNextPost(posts) {
    return posts.find(p => p.status === 'ready');
}

function markPosted(posts, postId) {
    const post = posts.find(p => p.id === postId);
    if (post) {
        post.status = 'posted';
        post.postedAt = new Date().toISOString();
    }
    savePosts(posts);
}

// ─── Thread Posting ─────────────────────────────────
async function executeThread(page, posts, threadPost) {
    log('post', `Posting thread: "${threadPost.content.substring(0, 60)}..."`);

    if (CONFIG.dryRun) {
        log('warn', '[DRY RUN] Would post thread. Skipping.');
        return; // Don't mark as posted in dry-run
    }

    // Post first tweet via compose dialog (with image if present)
    await page.goto('https://x.com/compose/post', { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(3000);

    const tweetBox = page.locator('[role="dialog"] [data-testid="tweetTextarea_0"]').first();
    await tweetBox.waitFor({ state: 'visible', timeout: 10000 });
    await tweetBox.click();
    // Use keyboard.type() instead of fill() to trigger proper React DOM events
    await page.keyboard.type(threadPost.content, { delay: 5 });
    await page.waitForTimeout(1500);

    // Attach image to first tweet of thread
    await attachImage(page, threadPost.image, '[role="dialog"]');

    const postButton = page.locator('[role="dialog"] [data-testid="tweetButton"]').first();
    try {
        await page.waitForFunction(() => {
            const btn = document.querySelector('[role="dialog"] [data-testid="tweetButton"]');
            return btn && btn.getAttribute('aria-disabled') !== 'true' && !btn.disabled;
        }, { timeout: 15000 });
    } catch (e) {
        log('warn', 'Thread post button still disabled — attempting click anyway');
    }
    await postButton.click({ force: true });
    await page.waitForTimeout(4000);

    log('success', 'Thread [1] posted.');
    markPosted(posts, threadPost.id);

    // Navigate to profile to find the latest tweet
    await page.goto(`https://x.com/${CONFIG.username}`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(3000);

    // Get the first tweet link (most recent)
    const firstTweetLink = page.locator('article a[href*="/status/"]').first();
    let lastTweetUrl = null;
    try {
        const href = await firstTweetLink.getAttribute('href', { timeout: 10000 });
        if (href) lastTweetUrl = `https://x.com${href}`;
    } catch (e) {
        log('warn', 'Could not find tweet URL for thread continuation');
    }


    // Post thread parts as replies
    const threadParts = posts.filter(
        p => p.status === 'ready' && p.type === 'thread_part' && p.threadGroup === threadPost.threadGroup
    );

    for (let i = 0; i < threadParts.length; i++) {
        const part = threadParts[i];
        await page.waitForTimeout(5000 + Math.random() * 5000);

        if (lastTweetUrl) {
            try {
                await page.goto(lastTweetUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
                await page.waitForTimeout(3000);

                await postReplyOnTweet(page, part.content, part.image);

                log('success', `Thread [${i + 2}] posted.`);
                markPosted(posts, part.id);

                // Update lastTweetUrl for the next part
                await page.goto(`https://x.com/${CONFIG.username}`, { waitUntil: 'domcontentloaded', timeout: 20000 });
                await page.waitForTimeout(2000);
                try {
                    const href2 = await page.locator('article a[href*="/status/"]').first().getAttribute('href', { timeout: 5000 });
                    if (href2) lastTweetUrl = `https://x.com${href2}`;
                } catch (e) { /* keep old URL */ }
            } catch (err) {
                log('error', `Thread part [${i + 2}] failed: ${err.message}`);
            }
        }
    }

    // Post reply with link
    if (threadPost.replyContent && lastTweetUrl) {
        await page.waitForTimeout(3000 + Math.random() * 3000);
        try {
            await page.goto(lastTweetUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await page.waitForTimeout(3000);

            await postReplyOnTweet(page, threadPost.replyContent);

            log('success', 'Thread reply (link) posted.');
        } catch (err) {
            log('error', `Thread reply failed: ${err.message}`);
        }
    }
}

// ─── Main Post Logic ────────────────────────────────
async function postNext() {
    let browser;
    try {
        const posts = loadPosts();
        const nextPost = getNextPost(posts);

        // If no queued posts, generate one with AI
        if (!nextPost) {
            log('info', 'Post queue empty — generating with AI...');
            const aiContent = await generatePost();
            if (!aiContent) {
                log('error', 'AI post generation failed. Skipping.');
                return;
            }

            browser = await launchBrowser();
            const { context, page } = await getAuthenticatedContext(browser);

            // Post the AI-generated tweet
            await postTweet(page, aiContent);
            log('success', `AI-generated tweet posted: "${aiContent.substring(0, 60)}..."`);

            // Save auth state
            await context.storageState({ path: CONFIG.storageFile });
            log('success', '--- Post cycle complete (AI-generated) ---');

            await page.close();
            await context.close();
            return;
        }

        browser = await launchBrowser();
        const { context, page } = await getAuthenticatedContext(browser);

        if (nextPost.type === 'thread') {
            await executeThread(page, posts, nextPost);
        } else if (nextPost.replyUrl) {
            // Explicit reply to another tweet
            log('info', `Posting as reply to: ${nextPost.replyUrl}`);
            await postReply(page, nextPost.content, nextPost.replyUrl);
            markPosted(posts, nextPost.id);
        } else {
            await postTweet(page, nextPost.content, nextPost.image);
            markPosted(posts, nextPost.id);

            // Post reply with link
            if (nextPost.replyContent) {
                await page.waitForTimeout(3000 + Math.random() * 3000);
                // Go to profile to find the tweet we just posted
                await page.goto(`https://x.com/${CONFIG.username}`, { waitUntil: 'domcontentloaded', timeout: 20000 });
                await page.waitForTimeout(3000);
                const tweetLink = page.locator('article a[href*="/status/"]').first();
                try {
                    const href = await tweetLink.getAttribute('href', { timeout: 10000 });
                    if (href) {
                        const tweetUrl = `https://x.com${href}`;
                        await postReply(page, nextPost.replyContent, tweetUrl);
                    }
                } catch (e) {
                    log('warn', 'Could not find tweet for reply');
                }
            }
        }

        // Save auth state after successful posting
        await context.storageState({ path: CONFIG.storageFile });

        savePosts(posts);
        log('success', '--- Post cycle complete ---');

        await page.close();
        await context.close();
    } catch (err) {
        log('error', `Post failed: ${err.message}`);
        console.error(err);
    } finally {
        if (browser) await browser.close();
    }
}

// ─── Helpers ────────────────────────────────────────
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// ─── Reply Check Runner ─────────────────────────────
async function checkReplies() {
    let browser;
    try {
        browser = await launchBrowser();
        const { context, page } = await getAuthenticatedContext(browser);

        const result = await processReplies(page, CONFIG.dryRun);

        // Save auth state after successful check
        await context.storageState({ path: CONFIG.storageFile });

        await page.close();
        await context.close();
        return result;
    } catch (err) {
        log('error', `Reply check failed: ${err.message}`);
        console.error(err);
        return { processed: 0, replied: 0 };
    } finally {
        if (browser) await browser.close();
    }
}

// ─── Entry Point ────────────────────────────────────
const args = process.argv.slice(2);
const isOnce = args.includes('--once');
const isReply = args.includes('--reply');
const isDryRun = args.includes('--dry-run');

if (isDryRun) CONFIG.dryRun = true;

if (isReply) {
    // Single reply check
    log('info', `Running reply check${CONFIG.dryRun ? ' (DRY RUN)' : ''}...`);
    checkReplies().then(() => process.exit(0)).catch(err => {
        log('error', err.message);
        process.exit(1);
    });
} else if (isOnce) {
    log('info', `Running single post${CONFIG.dryRun ? ' (DRY RUN)' : ''}...`);
    postNext().then(() => process.exit(0)).catch(err => {
        log('error', err.message);
        process.exit(1);
    });
} else {
    log('info', `Starting X Auto-Poster for @${CONFIG.username}`);
    log('info', `Post schedule: ${CONFIG.cronSchedule} (Asia/Tokyo)`);
    log('info', `Reply check: ${CONFIG.replyCheckInterval} (Asia/Tokyo)`);
    log('info', `Dry run: ${CONFIG.dryRun}`);
    log('info', `Post queue: ${CONFIG.postQueueFile}`);
    log('info', '---');

    // Post scheduler
    cron.schedule(CONFIG.cronSchedule, () => {
        log('info', '⏰ Cron triggered — posting next in queue...');
        postNext();
    }, {
        timezone: 'Asia/Tokyo',
    });

    // Reply checker (every 10 min)
    cron.schedule(CONFIG.replyCheckInterval, () => {
        log('info', '💬 Reply check triggered...');
        checkReplies();
    }, {
        timezone: 'Asia/Tokyo',
    });

    log('success', 'Cron scheduler running (posts + replies). Waiting for triggers...');
}
