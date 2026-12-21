import { createClient } from "npm:@supabase/supabase-js@2";
import { GoogleAuth } from "npm:google-auth-library@9";

type PushRequest =
  | { kind: "chat_message"; message_id: string }
  | { kind: "friend_request"; request_id: string }
  | { kind: "location_request"; session_id: string }
  | { kind: "group_ride_event"; event_id: string }
  | { kind: "group_ride_alert"; alert_id: string };

const SUPPORTED_GROUP_RIDE_PUSH_EVENTS = new Set([
  "participant_joined",
  "participant_left",
  "participant_removed",
  "ride_started",
  "ride_ended",
  "ride_cancelled",
  "leader_changed",
  "sweep_changed",
  "join_requested",
  "join_approved",
  "join_rejected",
  "friend_invited",
  "friend_invite_accepted",
]);

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const MAX_SENDER_NAME_LENGTH = 40;
const CONTROL_CHARS_REGEX = /[\u0000-\u001F\u007F]/g;
const URL_REGEX = /\bhttps?:\/\/\S+/gi;
const EMAIL_REGEX = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const COORDINATE_PAIR_REGEX = /(-?\d{1,3}\.\d{2,})\s*[,;/]\s*(-?\d{1,3}\.\d{2,})/g;
const LONG_DECIMAL_REGEX = /-?\d{1,3}\.\d{4,}/g;
const PHONE_NUMBER_REGEX = /(?<!\d)\+?\d[\d\s().-]{6,}\d(?!\d)/g;

function isLikelyCoordinatePair(firstRaw: string, secondRaw: string): boolean {
  const first = Number(firstRaw);
  const second = Number(secondRaw);
  if (!Number.isFinite(first) || !Number.isFinite(second)) return false;
  const latLon = Math.abs(first) <= 90 && Math.abs(second) <= 180;
  const lonLat = Math.abs(second) <= 90 && Math.abs(first) <= 180;
  return latLon || lonLat;
}

function sanitizePushSenderName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let cleaned = raw
    .replace(CONTROL_CHARS_REGEX, " ")
    .replace(URL_REGEX, "")
    .replace(EMAIL_REGEX, "")
    .replace(COORDINATE_PAIR_REGEX, (match, a: string, b: string) =>
      isLikelyCoordinatePair(a, b) ? "" : match
    )
    .replace(LONG_DECIMAL_REGEX, "")
    .replace(PHONE_NUMBER_REGEX, (match) => {
      const digitCount = match.replace(/\D/g, "").length;
      return digitCount >= 7 ? "" : match;
    })
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.startsWith("@")) {
    cleaned = cleaned.slice(1).trim();
  }
  if (!cleaned) return "";
  return cleaned.length > MAX_SENDER_NAME_LENGTH
    ? cleaned.slice(0, MAX_SENDER_NAME_LENGTH).trim()
    : cleaned;
}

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

  // Resolve the sender name from the profile, then authenticated account metadata.
  const { data: senderProfile, error: senderProfileError } = await admin.from("profiles")
    .select("display_name, username")
    .eq("user_id", user.id)
    .maybeSingle();
  if (senderProfileError) {
    console.error("Push sender profile lookup failed:", senderProfileError.message);
  }
  const { data: authUserResult, error: authUserError } = await admin.auth.admin.getUserById(user.id);
  if (authUserError) {
    console.error("Push sender auth metadata lookup failed:", authUserError.message);
  }
  const metadata = authUserResult.user?.user_metadata ?? {};
  const metadataName = [
    metadata.display_name,
    metadata.full_name,
    metadata.name,
    metadata.username,
  ].find((value) => typeof value === "string" && value.trim().length > 0);
  const profileDisplayName = senderProfile?.display_name?.trim() ?? "";
  const profileUsername = senderProfile?.username?.trim() ?? "";
  const resolvedMetadataName = typeof metadataName === "string" ? metadataName.trim() : "";
  const nameSource = profileDisplayName
    ? "profile.display_name"
    : profileUsername
      ? "profile.username"
      : resolvedMetadataName
        ? "auth.user_metadata"
        : "fallback";
  const senderName =
    profileDisplayName ||
    profileUsername ||
    resolvedMetadataName ||
    "ChaTrack";

  let payloadSenderName = senderName;
  let payloadNameSource = nameSource;
  let recipientIds: string[] = [];
  let eventId: string | null = null;
  let eventType: string | null = null;
  let title = senderName;
  let body = "You have a new notification.";
  let data: Record<string, string> = { type: payload?.kind ?? "unknown" };
  let androidChannelId = "wayline_messages";

  if (payload?.kind === "chat_message" && typeof payload.message_id === "string") {
    const { data: message } = await admin.from("messages")
      .select("id, sender_id, conversation_id, body, message_type, file_name, media_mime_type")
      .eq("id", payload.message_id).maybeSingle();
    if (!message || message.sender_id !== user.id) return json({ error: "Message not found or not owned by caller" }, 403);
    const { data: conversation } = await admin.from("conversations")
      .select("user_low, user_high").eq("id", message.conversation_id).maybeSingle();
    if (!conversation || ![conversation.user_low, conversation.user_high].includes(user.id)) return json({ error: "Conversation access denied" }, 403);
    const peerId = conversation.user_low === user.id ? conversation.user_high : conversation.user_low;
    recipientIds = [peerId];
    eventId = message.id;
    eventType = "chat_message";
    const attachmentName = typeof message.file_name === "string" ? message.file_name.trim() : "";
    const attachmentMime = typeof message.media_mime_type === "string" ? message.media_mime_type.toLowerCase() : "";
    body =
      message.message_type === "voice"
        ? "Sent you a voice message"
        : message.message_type === "video"
          ? "Sent you a video message"
          : message.message_type === "image"
            ? "📷 Photo"
            : message.message_type === "file"
              ? attachmentMime.startsWith("video/")
                ? "🎥 Video"
                : attachmentMime.startsWith("audio/")
                  ? attachmentName ? `🎵 ${attachmentName}` : "🎵 Audio"
                  : attachmentName ? `📎 ${attachmentName}` : "📎 File"
              : message.body;
    data = { type: "chat_message", conversationId: message.conversation_id };
  } else if (payload?.kind === "friend_request" && typeof payload.request_id === "string") {
    const { data: request } = await admin.from("friend_requests")
      .select("id, sender_id, recipient_id, status")
      .eq("id", payload.request_id).maybeSingle();
    if (!request || request.sender_id !== user.id || request.status !== "pending") return json({ error: "Friend request not found or not owned by caller" }, 403);
    recipientIds = [request.recipient_id];
    eventId = request.id;
    eventType = "friend_request";
    body = "Sent you a friend request.";
    data = { type: "friend_request" };
  } else if (payload?.kind === "location_request" && typeof payload.session_id === "string") {
    const { data: session } = await admin.from("location_share_sessions")
      .select("id, requester_id, recipient_id, status, expires_at")
      .eq("id", payload.session_id).maybeSingle();
    if (!session || session.requester_id !== user.id || session.status !== "pending" || new Date(session.expires_at).getTime() <= Date.now()) return json({ error: "Location request not found or not owned by caller" }, 403);
    recipientIds = [session.recipient_id];
    eventId = session.id;
    eventType = "location_request";
    body = "Wants to share live locations with you.";
    data = { type: "location_request", sessionId: session.id };
  } else if (payload?.kind === "group_ride_event" && typeof payload.event_id === "string") {
    const { data: eventRow } = await admin.from("group_ride_events")
      .select("id, ride_id, actor_user_id, target_user_id, event_type")
      .eq("id", payload.event_id).maybeSingle();
    if (!eventRow || eventRow.actor_user_id !== user.id) {
      return json({ error: "Group Ride event not found or not owned by caller" }, 403);
    }
    if (!SUPPORTED_GROUP_RIDE_PUSH_EVENTS.has(eventRow.event_type)) {
      return json({ error: "Group Ride event type is not enabled for push delivery" }, 400);
    }
    const { data: ride } = await admin.from("group_rides")
      .select("id, name, status, leader_user_id")
      .eq("id", eventRow.ride_id).maybeSingle();
    if (!ride) return json({ error: "Group Ride not found" }, 404);

    const uniqueRecipients = new Set<string>();
    let activeParticipantCount: number | null = null;
    const eventTypeStr = eventRow.event_type;
    if (eventTypeStr === "join_requested" || eventTypeStr === "friend_invite_accepted") {
      const leaderTarget = eventRow.target_user_id || ride.leader_user_id;
      if (leaderTarget && leaderTarget !== user.id) {
        uniqueRecipients.add(leaderTarget);
      }
    } else if (
      eventTypeStr === "join_approved" ||
      eventTypeStr === "join_rejected" ||
      eventTypeStr === "friend_invited" ||
      eventTypeStr === "participant_removed"
    ) {
      if (eventRow.target_user_id && eventRow.target_user_id !== user.id) {
        uniqueRecipients.add(eventRow.target_user_id);
      }
    } else {
      // Fetch active ride participants (never include secrets/tokens/coordinates in notifications).
      const { data: participants, error: participantsError } = await admin.from("group_ride_participants")
        .select("user_id")
        .eq("ride_id", ride.id)
        .eq("status", "active");
      if (participantsError) {
        return json({ error: "Could not resolve Group Ride participants" }, 500);
      }
      activeParticipantCount = (participants ?? []).filter((row) => Boolean(row.user_id)).length;
      for (const row of participants ?? []) {
        if (row.user_id && row.user_id !== user.id) uniqueRecipients.add(row.user_id);
      }
    }

    if (uniqueRecipients.size === 0) {
      return json({ sent: 0, reason: "no_other_participants" });
    }

    recipientIds = Array.from(uniqueRecipients);
    eventId = eventRow.id;
    eventType = "group_ride_update";
    title = ride.name;

    switch (eventRow.event_type) {
      case "participant_joined":
        body = `${senderName} joined ${ride.name}.`;
        break;
      case "participant_left":
        body = `${senderName} left ${ride.name}.`;
        break;
      case "participant_removed":
        body = `You were removed from ${ride.name}.`;
        break;
      case "join_requested":
        body = `${senderName} requested to join ${ride.name}.`;
        break;
      case "join_approved":
        body = `Your request to join ${ride.name} was approved.`;
        break;
      case "join_rejected":
        body = `Your request to join ${ride.name} was declined.`;
        break;
      case "friend_invited":
        body = `${senderName} invited you to join ${ride.name}.`;
        break;
      case "friend_invite_accepted":
        body = `${senderName} accepted your invite to ${ride.name}.`;
        break;
      case "ride_started":
        body = `${senderName} started ${ride.name}.`;
        break;
      case "ride_ended":
        body = `${senderName} ended ${ride.name}.`;
        break;
      case "ride_cancelled":
        body = `${ride.name} was cancelled by the ride leader.`;
        break;
      case "leader_changed":
        body = eventRow.target_user_id
          ? `Leadership for ${ride.name} was transferred.`
          : `Ride leader updated for ${ride.name}.`;
        break;
      case "sweep_changed":
        body = `Sweep rider assignment updated for ${ride.name}.`;
        break;
      default:
        body = `Update in ${ride.name}.`;
        break;
    }

    data = {
      type: "group_ride_update",
      groupRideId: ride.id,
      groupRideEventType: eventRow.event_type,
      ...(eventRow.event_type === "ride_started" && activeParticipantCount !== null && activeParticipantCount >= 1
        ? { participantCount: String(activeParticipantCount) }
        : {}),
    };
  } else if (payload?.kind === "group_ride_alert" && typeof payload.alert_id === "string") {
    const { data: alertRow } = await admin.from("group_ride_alerts")
      .select("id, ride_id, sender_user_id, alert_kind, status")
      .eq("id", payload.alert_id).maybeSingle();
    if (!alertRow || alertRow.sender_user_id !== user.id) {
      return json({ error: "Group Ride alert not found or not owned by caller" }, 403);
    }
    if (alertRow.status !== "active") {
      return json({ sent: 0, reason: "alert_not_active" });
    }
    const { data: ride } = await admin.from("group_rides")
      .select("id, name, status")
      .eq("id", alertRow.ride_id).maybeSingle();
    if (!ride) return json({ error: "Group Ride not found" }, 404);
    if (ride.status !== "active") {
      return json({ sent: 0, reason: "ride_not_active" });
    }

    // Resolve recipients strictly from active participants of this exact ride, excluding sender.
    // Coordinates are intentionally omitted from push payloads; recipients open the ride map.
    const { data: participants, error: participantsError } = await admin.from("group_ride_participants")
      .select("user_id")
      .eq("ride_id", ride.id)
      .eq("status", "active");
    if (participantsError) {
      return json({ error: "Could not resolve Group Ride participants" }, 500);
    }

    const uniqueRecipients = new Set<string>();
    for (const row of participants ?? []) {
      if (row.user_id && row.user_id !== user.id) uniqueRecipients.add(row.user_id);
    }
    if (uniqueRecipients.size === 0) {
      return json({ sent: 0, reason: "no_other_participants" });
    }

    recipientIds = Array.from(uniqueRecipients);
    eventId = alertRow.id;
    eventType = "group_ride_alert";

    // Match foreground Realtime sender identity (`public.profiles` display_name, then
    // username, then 'Rider'), sanitized and length-limited without trusting client input.
    const alertProfileDisplayName = sanitizePushSenderName(senderProfile?.display_name);
    const alertProfileUsername = sanitizePushSenderName(senderProfile?.username);
    const alertSenderName =
      alertProfileDisplayName ||
      alertProfileUsername ||
      "Rider";
    payloadSenderName = alertSenderName;
    payloadNameSource = alertProfileDisplayName
      ? "profile.display_name"
      : alertProfileUsername
        ? "profile.username"
        : "fallback";

    switch (alertRow.alert_kind) {
      case "fuel":
        title = `Fuel Stop Needed · ${ride.name}`;
        body = `${alertSenderName} needs a fuel stop.`;
        androidChannelId = "wayline_group_ride_alerts";
        break;
      case "break":
        title = `Break Requested · ${ride.name}`;
        body = `${alertSenderName} requested a rest break.`;
        androidChannelId = "wayline_group_ride_alerts";
        break;
      case "help":
        title = `Help Requested · ${ride.name}`;
        body = `${alertSenderName} needs assistance in ${ride.name}.`;
        androidChannelId = "wayline_group_ride_alerts";
        break;
      case "sos":
        title = `SOS EMERGENCY · ${ride.name}`;
        body = `${alertSenderName} triggered an SOS alert in ${ride.name}. Tap to open the ride map.`;
        androidChannelId = "wayline_group_ride_sos";
        break;
      default:
        return json({ error: "Unsupported Group Ride alert type" }, 400);
    }

    data = {
      type: "group_ride_alert",
      groupRideId: ride.id,
      groupRideAlertId: alertRow.id,
      groupRideAlertKind: alertRow.alert_kind,
      channelId: androidChannelId,
      senderName: alertSenderName,
    };
  } else {
    return json({ error: "Unsupported notification event" }, 400);
  }

  if (!recipientIds.length || !eventId || !eventType) {
    return json({ error: "Notification recipient could not be resolved" }, 400);
  }

  // Check the recipient's per-conversation mute preference before claiming or
  // sending a delivery. This covers Android while the app is backgrounded or closed.
  if (eventType === "chat_message" && recipientIds.length === 1) {
    const { data: muteState, error: muteLookupError } = await admin.from("conversation_user_state")
      .select("muted_until")
      .eq("conversation_id", data.conversationId)
      .eq("user_id", recipientIds[0])
      .maybeSingle();
    if (muteLookupError) {
      console.error("Push mute preference lookup failed:", muteLookupError.message);
      return json({ error: "Could not verify chat notification preferences" }, 500);
    }
    if (muteState?.muted_until && new Date(muteState.muted_until).getTime() > Date.now()) {
      return json({ sent: 0, reason: "conversation_muted" });
    }
  }

  data = { ...data, senderName: payloadSenderName };

  // Temporary diagnostics: never log message text, auth tokens, device tokens, or user IDs.
  console.info("[push-diagnostic] sender name resolved", {
    eventType,
    recipientCount: recipientIds.length,
    profileFound: Boolean(senderProfile),
    profileLookupSucceeded: !senderProfileError,
    authMetadataLookupSucceeded: !authUserError,
    nameSource: payloadNameSource,
    resolvedTitle: title,
  });

  let serviceAccount: { client_email: string; private_key: string; project_id?: string };
  try {
    serviceAccount = JSON.parse(serviceAccountRaw);
  } catch {
    return json({ error: "Firebase service account secret is invalid JSON" }, 503);
  }
  if (serviceAccount.project_id && serviceAccount.project_id !== projectId) {
    return json({ error: "Firebase project ID does not match service account" }, 503);
  }

  const googleAuth = new GoogleAuth({
    credentials: serviceAccount,
    scopes: ["https://www.googleapis.com/auth/firebase.messaging"],
  });
  const authClient = await googleAuth.getClient();
  const accessTokenResult = await authClient.getAccessToken();
  const accessToken = typeof accessTokenResult === "string" ? accessTokenResult : accessTokenResult.token;
  if (!accessToken) return json({ error: "Could not obtain Firebase access token" }, 502);

  let totalSent = 0;
  let totalFailed = 0;
  let skippedAlreadyProcessed = 0;
  let recipientsWithoutDevices = 0;

  for (const recipientId of recipientIds) {
    const eventKey = `${eventType}:${eventId}:${recipientId}`;
    const { error: claimError } = await admin.from("push_notification_deliveries").insert({
      event_key: eventKey,
      event_type: eventType,
      event_id: eventId,
      sender_id: user.id,
      recipient_id: recipientId,
      status: "pending",
    });
    if (claimError) {
      const { data: existing } = await admin.from("push_notification_deliveries")
        .select("status").eq("event_key", eventKey).maybeSingle();
      if (existing?.status === "sent" || existing?.status === "pending") {
        skippedAlreadyProcessed += 1;
        continue;
      }
      if (!existing || existing.status !== "failed") {
        totalFailed += 1;
        continue;
      }
      const { error: retryError } = await admin.from("push_notification_deliveries")
        .update({ status: "pending", updated_at: new Date().toISOString() })
        .eq("event_key", eventKey).eq("status", "failed");
      if (retryError) {
        totalFailed += 1;
        continue;
      }
    }

    const { data: devices, error: devicesError } = await admin.from("push_devices")
      .select("id, token").eq("user_id", recipientId);
    if (devicesError || !devices?.length) {
      await admin.from("push_notification_deliveries")
        .update({ status: "failed", updated_at: new Date().toISOString() })
        .eq("event_key", eventKey);
      if (devicesError) totalFailed += 1;
      else recipientsWithoutDevices += 1;
      continue;
    }

    const isDataOnlyAndroid =
      eventType === "chat_message" ||
      eventType === "group_ride_alert" ||
      (eventType === "group_ride_update" &&
        (data.groupRideEventType === "ride_started" ||
          data.groupRideEventType === "ride_ended" ||
          data.groupRideEventType === "ride_cancelled" ||
          data.groupRideEventType === "participant_removed"));

    const results = await Promise.all(devices.map(async (device) => {
      const response = await fetch(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          message: {
            token: device.token,
            // Chat messages, Group Ride alerts, and ride lifecycle updates (ride_started,
            // ride_ended, ride_cancelled) are data-only on Android so the native service
            // handles suppression, deduplication, priority channels, background voice
            // announcements, and ended-ride cleanup consistently. Other event types keep
            // standard FCM notification payloads.
            ...(isDataOnlyAndroid
              ? {}
              : { notification: { title, body } }),
            data: { ...data, senderName: payloadSenderName, title, body },
            android: {
              priority: "HIGH",
              ...(isDataOnlyAndroid
                ? {}
                : {
                    notification: {
                      channel_id: androidChannelId,
                      sound: "default",
                      default_sound: true,
                    },
                  }),
            },
          },
        }),
      });
      console.info("[push-diagnostic] FCM send result", {
        eventType,
        httpStatus: response.status,
        ok: response.ok,
        notificationTitle: title,
      });
      if (response.status === 404 || response.status === 400) {
        const errorText = await response.text();
        console.error("[push-diagnostic] FCM rejected message", {
          eventType,
          httpStatus: response.status,
          error: errorText.slice(0, 1000),
        });
        if (/UNREGISTERED|registration-token-not-registered|INVALID_ARGUMENT/.test(errorText)) {
          await admin.from("push_devices").delete().eq("id", device.id);
        }
      }
      return response.ok;
    }));

    const sent = results.filter(Boolean).length;
    const failed = results.length - sent;
    totalSent += sent;
    totalFailed += failed;
    await admin.from("push_notification_deliveries")
      .update({ status: sent > 0 ? "sent" : "failed", updated_at: new Date().toISOString() })
      .eq("event_key", eventKey);
  }

  if (totalSent === 0 && totalFailed === 0) {
    if (skippedAlreadyProcessed > 0) {
      return json({ sent: 0, reason: "already_processed" });
    }
    if (recipientsWithoutDevices > 0) {
      return json({ sent: 0, reason: "no_registered_devices" });
    }
  }

  return json({ sent: totalSent, failed: totalFailed });
});
