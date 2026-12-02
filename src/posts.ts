import { resolvePostChannels } from "./providers.js";
import { db, findOwnedRender, now, transaction, type Post } from "./store.js";

export class PostUpdateError extends Error {
  status: number;
  code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface UpdatePostInput {
  render_id?: unknown;
  account_id?: unknown;
  channel_ids?: unknown;
  title?: unknown;
  description?: unknown;
  scheduled_at?: unknown;
}

function applyPostUpdate(post: Post, uid: number, input: UpdatePostInput): Post {
  if (post.status !== "scheduled") {
    throw new PostUpdateError(400, "Only scheduled posts can be updated.", "post_not_editable");
  }

  let nextRenderId = post.render_id;
  if (input.render_id !== undefined) {
    const r = findOwnedRender(String(input.render_id || ""), uid);
    if (!r) {
      throw new PostUpdateError(404, "render not found");
    }
    if (r.status !== "completed") {
      throw new PostUpdateError(400, "render the clip before scheduling");
    }
    nextRenderId = r.id;
  }

  let nextTitle = post.title;
  if (input.title !== undefined) {
    if (typeof input.title !== "string") {
      throw new PostUpdateError(400, "title must be a string");
    }
    nextTitle = input.title.slice(0, 500);
  }

  let nextDescription = post.description;
  if (input.description !== undefined) {
    if (typeof input.description !== "string") {
      throw new PostUpdateError(400, "description must be a string");
    }
    nextDescription = input.description.slice(0, 10000);
  }

  let nextScheduledAt = post.scheduled_at;
  if (input.scheduled_at !== undefined) {
    if (input.scheduled_at === null) {
      nextScheduledAt = now();
    } else if (typeof input.scheduled_at === "number" && Number.isFinite(input.scheduled_at)) {
      nextScheduledAt = input.scheduled_at;
    } else {
      throw new PostUpdateError(
        400,
        "scheduled_at must be a Unix timestamp in seconds",
        "invalid_scheduled_at"
      );
    }
  }

  const switchingAccount =
    input.account_id !== undefined && String(input.account_id || "") !== post.account_id;
  const updatingChannels = input.channel_ids !== undefined;

  let nextAccountId = post.account_id;
  let nextProvider = post.provider;
  let nextNetwork = post.network;
  let nextChannels = post.channels;

  if (switchingAccount || updatingChannels) {
    const targetAccountId =
      input.account_id !== undefined ? String(input.account_id || "") : post.account_id;
    const acc = db.accounts.get(targetAccountId);
    if (!acc || acc.user_id !== uid) {
      throw new PostUpdateError(404, "account not found");
    }
    if (updatingChannels) {
      if (!Array.isArray(input.channel_ids) || !input.channel_ids.length) {
        throw new PostUpdateError(400, "Select at least one connected channel.");
      }
    }
    const channelArg = updatingChannels ? input.channel_ids : undefined;
    const target = resolvePostChannels(acc, channelArg);
    if (!target) {
      throw new PostUpdateError(400, "Select at least one connected channel.");
    }
    nextAccountId = acc.id;
    nextProvider = acc.provider;
    nextNetwork = target.network;
    nextChannels = target.channels;
  }

  post.render_id = nextRenderId;
  post.account_id = nextAccountId;
  post.provider = nextProvider;
  post.network = nextNetwork;
  post.title = nextTitle;
  post.description = nextDescription;
  post.scheduled_at = nextScheduledAt;
  if (nextChannels !== undefined) {
    post.channels = nextChannels;
  } else {
    delete post.channels;
  }

  db.posts.update(post);
  return post;
}

export function updateScheduledPosts(
  uid: number,
  postIds: string[],
  input: UpdatePostInput
): Post[] {
  const uniqueIds = [...new Set(postIds.map((id) => String(id || "").trim()).filter(Boolean))];
  if (!uniqueIds.length) {
    throw new PostUpdateError(400, "post_id is required");
  }
  return transaction(() => {
    const existing = uniqueIds.map((id) => {
      const p = db.posts.get(id);
      if (!p || p.user_id !== uid) {
        throw new PostUpdateError(404, "post not found");
      }
      return p;
    });
    return existing.map((p) => applyPostUpdate(p, uid, input));
  });
}
