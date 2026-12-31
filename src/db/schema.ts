import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

export const users = pgTable("users", {
  id: uuid("id").defaultRandom().primaryKey(),

  name: text("name"),

  createdAt: timestamp("created_at", {
    withTimezone: true,
  })
    .defaultNow()
    .notNull(),

  disabledAt: timestamp("disabled_at", {
    withTimezone: true,
  }),
});

export const apiKeys = pgTable("api_keys", {
  id: uuid("id").defaultRandom().primaryKey(),

  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, {
      onDelete: "restrict",
    }),

  keyHash: text("key_hash")
    .notNull()
    .unique("api_keys_key_hash_unique"),

  name: text("name"),

  createdAt: timestamp("created_at", {
    withTimezone: true,
  })
    .defaultNow()
    .notNull(),

  revokedAt: timestamp("revoked_at", {
    withTimezone: true,
  }),
});

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type ApiKey = typeof apiKeys.$inferSelect;
export type NewApiKey = typeof apiKeys.$inferInsert;

export const messages = pgTable(
  "messages",
  {
    id: bigint("id", { mode: "bigint" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),

    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),

    role: text("role").notNull(),

    clientMessageId: uuid("client_message_id"),

    replyToId: bigint("reply_to_id", { mode: "bigint" }),

    content: text("content").notNull(),

    composedAt: timestamp("composed_at", {
      withTimezone: true,
    }),

    ingestedAt: timestamp("ingested_at", {
      withTimezone: true,
    })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique("messages_client_id_unique").on(table.userId, table.clientMessageId),
    unique("messages_reply_unique").on(table.replyToId),
    unique("messages_user_id_unique").on(table.userId, table.id),
    foreignKey({
      name: "messages_reply_fk",
      columns: [table.userId, table.replyToId],
      foreignColumns: [table.userId, table.id],
    }),
    check("messages_role_check", sql`${table.role} IN ('user', 'assistant')`),
    check(
      "messages_client_id_check",
      sql`(${table.role} = 'user') = (${table.clientMessageId} IS NOT NULL)`,
    ),
    check(
      "messages_reply_check",
      sql`(${table.role} = 'assistant') = (${table.replyToId} IS NOT NULL)`,
    ),
  ],
);

export type Message = typeof messages.$inferSelect;
export type NewMessage = typeof messages.$inferInsert;
