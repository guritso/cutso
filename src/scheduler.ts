import fs from "node:fs";
import { publicRenderUrl } from "./auth.js";
import { log } from "./log.js";
import { getProvider, type PublishResult } from "./providers.js";
import { isShuttingDown } from "./runtimeState.js";
import { parseAccountCredentials } from "./secrets.js";
import { claimScheduledPost, db, now, type Post } from "./store.js";

let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let publishStatusTimer: ReturnType<typeof setInterval> | null = null;
let checkingPublishStatus = false;

function savePublishResult(post: Post, result: PublishResult): void {
  post.status = result.pending ? "publishing" : result.failed ? "failed" : "published";
  post.result = JSON.stringify(result);
  post.error = result.error?.slice(0, 500) ?? null;
}

async function publishScheduledPosts(): Promise<void> {
  if (isShuttingDown()) return;
  const current = now();
  for (const post of db.posts.where("status", "scheduled")) {
    if (isShuttingDown()) break;
    if (post.status === "scheduled" && post.scheduled_at <= current) {
      if (!claimScheduledPost(post.id)) continue;
      try {
        const acc = db.accounts.get(post.account_id);
        const render = db.renders.get(post.render_id);
        const prov = getProvider(post.provider);
        if (!acc || !prov) throw new Error("account or provider was removed");
        if (!render?.path || !fs.existsSync(render.path)) {
          throw new Error("rendered file no longer exists");
        }
        const creds = parseAccountCredentials(acc.credentials);
        const targets =
          post.channels && post.channels.length > 0
            ? post.channels
            : acc.channels?.map((c) => ({ id: c.id, identifier: c.identifier, name: c.name }));
        const res = await prov.publish(
          render.path,
          post.title,
          post.description,
          creds,
          post.network,
          publicRenderUrl(post.render_id),
          targets
        );
        savePublishResult(post, res);
      } catch (err) {
        log.error("scheduler", `post ${post.id} failed`, err);
        post.status = "failed";
        post.error = err instanceof Error ? err.message.slice(0, 500) : "publish failed";
      }
      db.posts.update(post);
    }
  }
}

async function refreshPublishingPosts(): Promise<void> {
  if (checkingPublishStatus || isShuttingDown()) return;
  checkingPublishStatus = true;
  try {
    const unconfirmed = db.posts.where("status", "failed").filter((post) =>
      post.provider === "schedule-n-chill" && post.result && post.error?.endsWith(": Delivery failed"));
    for (const post of [...db.posts.where("status", "publishing"), ...unconfirmed]) {
      if (isShuttingDown()) break;
      const provider = getProvider(post.provider);
      if (!provider?.checkPublishStatus || !post.result || !post.channels?.length) continue;
      try {
        const pending = JSON.parse(post.result) as PublishResult;
        if (!pending.id || (post.status === "publishing" && !pending.pending)) continue;
        const account = db.accounts.get(post.account_id);
        const result = account
          ? await provider.checkPublishStatus(pending.id, parseAccountCredentials(account.credentials), post.channels)
          : { id: pending.id, url: "", failed: true, error: "account or provider was removed" };
        if (!result.pending || post.status === "failed") {
          savePublishResult(post, result);
          db.posts.update(post);
        }
      } catch (error) {
        log.error("scheduler", `Could not check the delivery of post ${post.id}`, error);
      }
    }
  } finally {
    checkingPublishStatus = false;
  }
}

export function startScheduler(): void {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    void publishScheduledPosts().catch((error) => log.error("scheduler", "Could not process scheduled posts", error));
  }, 5000);
  publishStatusTimer = setInterval(() => {
    void refreshPublishingPosts().catch((error) => log.error("scheduler", "Could not check publishing posts", error));
  }, 30000);
}

export function stopScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
  if (publishStatusTimer) {
    clearInterval(publishStatusTimer);
    publishStatusTimer = null;
  }
}
