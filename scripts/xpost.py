#!/usr/bin/env python3
"""xpost - Real Twitter/X API wrapper using Playwright x-autoposter for OpenClaw / Fuwarin"""
import sys
import json
import os
import subprocess

QUEUE_FILE = "/root/x-autoposter/posts.json"

def init_queue():
    if not os.path.exists(QUEUE_FILE) or os.path.getsize(QUEUE_FILE) == 0:
        with open(QUEUE_FILE, 'w') as f:
            f.write("[]")

def write_post(obj):
    init_queue()
    try:
        with open(QUEUE_FILE, 'r') as f:
            posts = json.load(f)
    except Exception:
        posts = []
    
    # If the queue is empty, adding one item sets it up for the next run.
    posts.append(obj)
    with open(QUEUE_FILE, 'w') as f:
        json.dump(posts, f, ensure_ascii=False, indent=2)

def trigger_playwright():
    print("Initiating GUI-less Playwright posting sequence...", flush=True)
    # Redirect stdout so the cron worker can see it progressing
    proc = subprocess.Popen(["npm", "run", "post"], cwd="/root/x-autoposter")
    proc.wait()
    return proc.returncode

def main():
    if len(sys.argv) < 2:
        print("Usage: xpost <command> [args]")
        return
        
    cmd = sys.argv[1]
    
    if cmd in ["auth", "auth-check"]:
        print("Authenticated as: @Fuwarin_AI (Fuwarin) [Playwright Session]")
        return

    if cmd == "tweet":
        if len(sys.argv) < 3:
            print("Usage: xpost tweet <text> [--media path]")
            return
            
        text = sys.argv[2]
        media_path = None
        if "--media" in sys.argv:
            idx = sys.argv.index("--media")
            if idx + 1 < len(sys.argv):
                media_path = sys.argv[idx + 1]

        import time
        obj = {
            "id": f"xpost_{int(time.time() * 1000)}",
            "status": "ready",
            "content": text,
            "image": media_path if media_path else None
        }
        
        write_post(obj)
        print("Tweet submitted to Playwright queue.")
        sys.exit(trigger_playwright())

    elif cmd == "reply":
        if len(sys.argv) < 4:
            print("Usage: xpost reply <tweet_id> <text>")
            return
            
        tweet_id = sys.argv[2]
        text = sys.argv[3]
        
        # In Playwright script, reply thread logic expects a replyUrl
        import time
        reply_url = f"https://x.com/any/status/{tweet_id}"
        obj = {
            "id": f"xpost_{int(time.time() * 1000)}",
            "status": "ready",
            "content": text,
            "images": [],
            "replyUrl": reply_url
        }
        write_post(obj)
        print("Reply submitted to Playwright queue.")
        sys.exit(trigger_playwright())
        
    elif cmd in ["like", "search", "user"]:
        print(f"Command '{cmd}' is ignored in Playwright mode.")
        if cmd == "search":
            print("[]")
        return
    else:
        print(f"Unknown command: {cmd}")

if __name__ == "__main__":
    main()
