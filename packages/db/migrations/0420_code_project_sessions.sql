ALTER TABLE "code_sessions" ADD COLUMN "code_project_id" uuid;--> statement-breakpoint
ALTER TABLE "code_sessions" ADD COLUMN "claude_session_id" text;--> statement-breakpoint
ALTER TABLE "code_projects" ADD COLUMN "allowed_commands" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "code_projects" ADD COLUMN "turn_timeout_seconds" integer DEFAULT 600 NOT NULL;--> statement-breakpoint
ALTER TABLE "code_sessions" ADD CONSTRAINT "code_sessions_code_project_id_code_projects_id_fk" FOREIGN KEY ("code_project_id") REFERENCES "public"."code_projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "code_sessions_code_project_id_index" ON "code_sessions" USING btree ("code_project_id");