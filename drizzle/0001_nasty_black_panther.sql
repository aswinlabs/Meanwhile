CREATE TABLE "messages" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "messages_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" uuid NOT NULL,
	"role" text NOT NULL,
	"client_message_id" uuid,
	"reply_to_id" bigint,
	"content" text NOT NULL,
	"composed_at" timestamp with time zone,
	"ingested_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messages_client_id_unique" UNIQUE("user_id","client_message_id"),
	CONSTRAINT "messages_reply_unique" UNIQUE("reply_to_id"),
	CONSTRAINT "messages_user_id_unique" UNIQUE("user_id","id"),
	CONSTRAINT "messages_role_check" CHECK ("messages"."role" IN ('user', 'assistant')),
	CONSTRAINT "messages_client_id_check" CHECK (("messages"."role" = 'user') = ("messages"."client_message_id" IS NOT NULL)),
	CONSTRAINT "messages_reply_check" CHECK (("messages"."role" = 'assistant') = ("messages"."reply_to_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_reply_fk" FOREIGN KEY ("user_id","reply_to_id") REFERENCES "public"."messages"("user_id","id") ON DELETE no action ON UPDATE no action;