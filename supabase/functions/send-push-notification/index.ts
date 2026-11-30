import { createClient } from "npm:@supabase/supabase-js@2";
import { GoogleAuth } from "npm:google-auth-library@9";

type PushRequest =
  | { kind: "chat_message"; message_id: string }
  | { kind: "friend_request"; request_id: string }
  | { kind: "location_request"; session_id: string };

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const projectId = Deno.env.get("FIREBASE_PROJECT_ID");
  const serviceAccountRaw = Deno.env.get("FIREBASE_SERVICE_ACCOUNT_JSON");
  if (!supabaseUrl || !anonKey || !serviceRoleKey || !projectId || !serviceAccountRaw) {
    return json({ error: "Push service is not configured" }, 503);
  }

  const authorization = req.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) return json({ error: "Unauthorized" }, 401);

  let payload: PushRequest;
  try {
    payload = await req.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }

  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: userResult, error: userError } = await userClient.auth.getUser();
  const user = userResult.user;
  if (userError || !user) return json({ error: "Unauthorized" }, 401);

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let recipientId: string | null = null;
  let title = "Wayline GPS";
  let body = "You have a new notification.";
  let data: Record<string, string> = { type: payload?.kind ?? "unknown" };

  if (payload?.kind === "chat_message" && typeof payload.message_id === "string") {
    const { data: message } = await admin.from("messages")
      .select("id, sender_id, conversation_id")
      .eq("id", payload.message_id).maybeSingle();
    if (!message || message.sender_id !== user.id) return json({ error: "Message not found or not owned by caller" }, 403);
    const { data: conversation } = await admin.from("conversations")
      .select("user_low, user_high").eq("id", message.conversation_id).maybeSingle();
    if (!conversation || ![conversation.user_low, conversation.user_high].includes(user.id)) return json({ error: "Conversation access denied" }, 403);
    recipientId = conversation.user_low === user.id ? conversation.user_high : conversation.user_low;
    title = "New message";
    body = "You received a new message.";
    data = { type: "chat_message", conversationId: message.conversation_id };
  } else if (payload?.kind === "friend_request" && typeof payload.request_id === "string") {
    const { data: request } = await admin.from("friend_requests")
      .select("id, sender_id, recipient_id, status")
      .eq("id", payload.request_id).maybeSingle();
    if (!request || request.sender_id !== user.id || request.status !== "pending") return json({ error: "Friend request not found or not owned by caller" }, 403);
    recipientId = request.recipient_id;
    title = "Friend request";
    body = "Someone sent you a friend request.";
    data = { type: "friend_request" };
  } else if (payload?.kind === "location_request" && typeof payload.session_id === "string") {
    const { data: session } = await admin.from("location_share_sessions")
      .select("id, requester_id, recipient_id, status, expires_at")
      .eq("id", payload.session_id).maybeSingle();
    if (!session || session.requester_id !== user.id || session.status !== "pending" || new Date(session.expires_at).getTime() <= Date.now()) return json({ error: "Location request not found or not owned by caller" }, 403);
    recipientId = session.recipient_id;
    title = "Location sharing request";
    body = "A friend wants to share live locations with you.";
    data = { type: "location_request", sessionId: session.id };
  } else {
    return json({ error: "Unsupported notification event" }, 400);
  }

  const { data: devices, error: devicesError } = await admin.from("push_devices")
    .select("id, token").eq("user_id", recipientId);
  if (devicesError) return json({ error: "Could not load recipient devices" }, 500);
  if (!devices?.length) return json({ sent: 0, reason: "no_registered_devices" });

  let serviceAccount: { client_email: string; private_key: string; project_id?: string };
  try {
    serviceAccount = JSON.parse(serviceAccountRaw);
  } catch {
    return json({ error: "Firebase service account secret is invalid JSON" }, 503);
  }
  if (serviceAccount.project_id && serviceAccount.project_id !== projectId) return json({ error: "Firebase project ID does not match service account" }, 503);

  const googleAuth = new GoogleAuth({
    credentials: serviceAccount,
    scopes: ["https://www.googleapis.com/auth/firebase.messaging"],
  });
  const authClient = await googleAuth.getClient();
  const accessTokenResult = await authClient.getAccessToken();
  const accessToken = typeof accessTokenResult === "string" ? accessTokenResult : accessTokenResult.token;
  if (!accessToken) return json({ error: "Could not obtain Firebase access token" }, 502);

  const results = await Promise.all(devices.map(async (device) => {
    const response = await fetch(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        message: {
          token: device.token,
          notification: { title, body },
          data,
          android: { priority: "HIGH", notification: { channel_id: "wayline_messages", sound: "default" } },
        },
      }),
    });
    if (response.status === 404 || response.status === 400) {
      const errorText = await response.text();
      if (/UNREGISTERED|registration-token-not-registered|INVALID_ARGUMENT/.test(errorText)) {
        await admin.from("push_devices").delete().eq("id", device.id);
      }
    }
    return response.ok;
  }));

  return json({ sent: results.filter(Boolean).length, failed: results.filter((ok) => !ok).length });
});
