import { sql } from "drizzle-orm";
import {
  bigint, boolean, customType, index, integer, jsonb, pgEnum, pgTable, primaryKey, text,
  timestamp, unique, uniqueIndex, uuid,
} from "drizzle-orm/pg-core";

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
};

const bytea = customType<{ data: Buffer }>({
  dataType() { return "bytea"; },
});

export const friendRequestStatus = pgEnum("friend_request_status", ["pending", "accepted", "declined", "cancelled"]);
export const groupRole = pgEnum("group_role", ["owner", "member"]);
export const channelKind = pgEnum("channel_kind", ["text", "voice"]);
export const conversationKind = pgEnum("conversation_kind", ["dm", "channel"]);
export const callStatus = pgEnum("call_status", ["ringing", "accepted", "declined", "cancelled", "missed", "ended"]);
export const voiceTargetKind = pgEnum("voice_target_kind", ["private_call", "channel"]);

export const images = pgTable("images", {
  id: uuid("id").primaryKey().defaultRandom(),
  contentType: text("content_type").notNull(),
  bytes: bytea("bytes").notNull(),
  byteSize: integer("byte_size").notNull(),
  createdBy: uuid("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull(),
  username: text("username").notNull(),
  avatarImageId: uuid("avatar_image_id").references(() => images.id, { onDelete: "set null" }),
  ...timestamps,
}, (t) => [uniqueIndex("users_email_lower_unique").on(sql`lower(${t.email})`), uniqueIndex("users_username_lower_unique").on(sql`lower(${t.username})`)]);

export const credentials = pgTable("credentials", {
  userId: uuid("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  passwordHash: text("password_hash").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const refreshSessions = pgTable("refresh_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("refresh_sessions_user_idx").on(t.userId)]);

export const friendRequests = pgTable("friend_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  senderId: uuid("sender_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  receiverId: uuid("receiver_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  status: friendRequestStatus("status").notNull().default("pending"),
  ...timestamps,
}, (t) => [index("friend_requests_receiver_status_idx").on(t.receiverId, t.status)]);

export const friendships = pgTable("friendships", {
  userLowId: uuid("user_low_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  userHighId: uuid("user_high_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.userLowId, t.userHighId] })]);

export const groups = pgTable("groups", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  ownerId: uuid("owner_id").notNull().references(() => users.id),
  iconImageId: uuid("icon_image_id").references(() => images.id, { onDelete: "set null" }),
  ...timestamps,
});

export const groupMembers = pgTable("group_members", {
  groupId: uuid("group_id").notNull().references(() => groups.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  role: groupRole("role").notNull().default("member"),
  joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.groupId, t.userId] }), index("group_members_user_idx").on(t.userId)]);

export const conversations = pgTable("conversations", {
  id: uuid("id").primaryKey().defaultRandom(),
  kind: conversationKind("kind").notNull(),
  nextSequence: bigint("next_sequence", { mode: "number" }).notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const conversationMembers = pgTable("conversation_members", {
  conversationId: uuid("conversation_id").notNull().references(() => conversations.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.conversationId, t.userId] }), index("conversation_members_user_idx").on(t.userId)]);

export const channels = pgTable("channels", {
  id: uuid("id").primaryKey().defaultRandom(),
  groupId: uuid("group_id").notNull().references(() => groups.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  kind: channelKind("kind").notNull(),
  conversationId: uuid("conversation_id").references(() => conversations.id, { onDelete: "set null" }),
  voiceRoomName: text("voice_room_name").unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("channels_group_name_lower_unique").on(t.groupId, sql`lower(${t.name})`)]);

export const dmPairs = pgTable("dm_pairs", {
  userLowId: uuid("user_low_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  userHighId: uuid("user_high_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  conversationId: uuid("conversation_id").notNull().unique().references(() => conversations.id, { onDelete: "cascade" }),
}, (t) => [primaryKey({ columns: [t.userLowId, t.userHighId] })]);

export const messages = pgTable("messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  conversationId: uuid("conversation_id").notNull().references(() => conversations.id, { onDelete: "cascade" }),
  senderId: uuid("sender_id").notNull().references(() => users.id),
  clientMessageId: uuid("client_message_id").notNull(),
  sequence: bigint("sequence", { mode: "number" }).notNull(),
  content: text("content").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("messages_sender_client_unique").on(t.senderId, t.clientMessageId),
  unique("messages_conversation_sequence_unique").on(t.conversationId, t.sequence),
  index("messages_conversation_created_idx").on(t.conversationId, t.sequence),
]);

export const privateCalls = pgTable("private_calls", {
  id: uuid("id").primaryKey().defaultRandom(),
  callerId: uuid("caller_id").notNull().references(() => users.id),
  calleeId: uuid("callee_id").notNull().references(() => users.id),
  status: callStatus("status").notNull().default("ringing"),
  roomName: text("room_name").notNull().unique(),
  ringsUntil: timestamp("rings_until", { withTimezone: true }).notNull(),
  answeredAt: timestamp("answered_at", { withTimezone: true }),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  ...timestamps,
}, (t) => [index("private_calls_participants_idx").on(t.callerId, t.calleeId, t.status)]);

export const voiceSessions = pgTable("voice_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  targetKind: voiceTargetKind("target_kind").notNull(),
  targetId: uuid("target_id").notNull(),
  roomName: text("room_name").notNull(),
  active: boolean("active").notNull().default(true),
  joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
  confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  leftAt: timestamp("left_at", { withTimezone: true }),
}, (t) => [index("voice_sessions_room_active_idx").on(t.roomName, t.active)]);

export const webhookEvents = pgTable("webhook_events", {
  id: text("id").primaryKey(),
  event: text("event").notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  payload: jsonb("payload").notNull(),
});

export const outboxEvents = pgTable("outbox_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  type: text("type").notNull(),
  audienceUserIds: uuid("audience_user_ids").array().notNull(),
  payload: jsonb("payload").notNull(),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  attempts: integer("attempts").notNull().default(0),
}, (t) => [index("outbox_unpublished_idx").on(t.publishedAt, t.occurredAt)]);
