import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cleanup-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

type ExpiredAttachmentRow = {
  id: string;
  media_path: string;
  cloud_expires_at: string;
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const cronSecret = Deno.env.get("CLEANUP_CRON_SECRET");
  if (!supabaseUrl || !serviceRoleKey) {
    return json({ error: "Supabase service environment is not configured" }, 503);
  }

  const authHeader = req.headers.get("Authorization")?.trim() ?? "";
  const headerSecret = req.headers.get("x-cleanup-secret")?.trim() ?? "";
  const isAuthorizedByServiceRole = authHeader === `Bearer ${serviceRoleKey}`;
  const isAuthorizedByCronSecret = Boolean(cronSecret && (headerSecret === cronSecret || authHeader === `Bearer ${cronSecret}`));

  if (!isAuthorizedByServiceRole && !isAuthorizedByCronSecret) {
    return json({ error: "Unauthorized" }, 401);
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: expiredRows, error: listError } = await admin.rpc("list_expired_attachments", {
    p_limit: 100,
  });
  if (listError) {
    return json({ error: "Failed to query expired attachments", details: listError.message }, 500);
  }

  const rows = (Array.isArray(expiredRows) ? expiredRows : []) as ExpiredAttachmentRow[];
  if (rows.length === 0) {
    return json({ checked: 0, deleted: 0, marked: 0 });
  }

  const deletedMessageIds: string[] = [];
  const failedPaths: string[] = [];

  for (const row of rows) {
    const { error: removeError } = await admin.storage
      .from("chat-attachments")
      .remove([row.media_path]);

    if (!removeError || /not found|no such/i.test(removeError.message ?? "")) {
      deletedMessageIds.push(row.id);
    } else {
      failedPaths.push(row.media_path);
    }
  }

  let markedCount = 0;
  if (deletedMessageIds.length > 0) {
    const { data: marked, error: markError } = await admin.rpc("mark_attachment_cloud_deleted", {
      p_message_ids: deletedMessageIds,
    });
    if (markError) {
      return json(
        {
          error: "Storage objects removed but failed to mark rows deleted",
          checked: rows.length,
          deleted: deletedMessageIds.length,
          failed: failedPaths.length,
        },
        500
      );
    }
    markedCount = typeof marked === "number" ? marked : deletedMessageIds.length;
  }

  return json({
    checked: rows.length,
    deleted: deletedMessageIds.length,
    marked: markedCount,
    failed: failedPaths.length,
  });
});
