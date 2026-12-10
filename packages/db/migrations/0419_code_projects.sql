CREATE TABLE "code_projects" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"machine_id" uuid,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"workspace_path" text NOT NULL,
	"claude_session_id" text,
	"dev_server_port" integer NOT NULL,
	"context" jsonb NOT NULL,
	"workspace_state" text DEFAULT 'preparing' NOT NULL,
	"workspace_error" text,
	"claude_md_digest" text,
	"claude_md_written_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "code_projects" ADD CONSTRAINT "code_projects_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_projects" ADD CONSTRAINT "code_projects_machine_id_machines_id_fk" FOREIGN KEY ("machine_id") REFERENCES "public"."machines"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_projects" ADD CONSTRAINT "code_projects_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_projects" ADD CONSTRAINT "code_projects_org_id_agent_id_agents_org_id_id_fk" FOREIGN KEY ("org_id","agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "code_projects_agent_slug_open" ON "code_projects" USING btree ("org_id","agent_id","slug") WHERE "code_projects"."archived_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "code_projects_machine_port_open" ON "code_projects" USING btree ("machine_id","dev_server_port") WHERE "code_projects"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "code_projects_org_id_agent_id_index" ON "code_projects" USING btree ("org_id","agent_id");