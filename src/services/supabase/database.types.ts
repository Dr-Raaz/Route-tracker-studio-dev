export type ProfileRow = {
  user_id: string;
  username: string;
  display_name: string | null;
  created_at: string;
  updated_at: string;
};

export interface Database {
  public: {
    Tables: {
      user_presence: {
        Row: { user_id: string; last_seen_at: string };
        Insert: { user_id: string; last_seen_at?: string };
        Update: { user_id?: string; last_seen_at?: string };
        Relationships: [];
      };
      profiles: {
        Row: ProfileRow;
        Insert: {
          user_id: string;
          username: string;
          display_name?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          user_id?: string;
          username?: string;
          display_name?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      push_devices: {
        Row: {
          id: string;
          user_id: string;
          token: string;
          platform: 'android';
          created_at: string;
          updated_at: string;
          last_seen_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          token: string;
          platform?: 'android';
          created_at?: string;
          updated_at?: string;
          last_seen_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          token?: string;
          platform?: 'android';
          created_at?: string;
          updated_at?: string;
          last_seen_at?: string;
        };
        Relationships: [];
      };
      friend_requests: {
        Row: {
          id: string;
          sender_id: string;
          recipient_id: string;
          status: 'pending' | 'accepted' | 'declined' | 'canceled';
          created_at: string;
          updated_at: string;
          responded_at: string | null;
        };
        Insert: {
          id?: string;
          sender_id: string;
          recipient_id: string;
          status?: 'pending' | 'accepted' | 'declined' | 'canceled';
          created_at?: string;
          updated_at?: string;
          responded_at?: string | null;
        };
        Update: {
          id?: string;
          sender_id?: string;
          recipient_id?: string;
          status?: 'pending' | 'accepted' | 'declined' | 'canceled';
          created_at?: string;
          updated_at?: string;
          responded_at?: string | null;
        };
        Relationships: [];
      };
      friendships: {
        Row: {
          id: string;
          user_low: string;
          user_high: string;
          created_at: string;
        };
        Insert: {
          id?: string;
          user_low: string;
          user_high: string;
          created_at?: string;
        };
        Update: {
          id?: string;
          user_low?: string;
          user_high?: string;
          created_at?: string;
        };
        Relationships: [];
      };
      conversations: {
        Row: {
          id: string;
          user_low: string;
          user_high: string;
          created_at: string;
          updated_at: string;
          last_message_at: string | null;
          last_message_id: string | null;
        };
        Insert: {
          id?: string;
          user_low: string;
          user_high: string;
          created_at?: string;
          updated_at?: string;
          last_message_at?: string | null;
          last_message_id?: string | null;
        };
        Update: {
          id?: string;
          user_low?: string;
          user_high?: string;
          created_at?: string;
          updated_at?: string;
          last_message_at?: string | null;
          last_message_id?: string | null;
        };
        Relationships: [];
      };
      conversation_participants: {
        Row: {
          conversation_id: string;
          user_id: string;
          last_read_at: string | null;
          last_read_message_id: string | null;
          last_delivered_at: string | null;
          last_delivered_message_id: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          conversation_id: string;
          user_id: string;
          last_read_at?: string | null;
          last_read_message_id?: string | null;
          last_delivered_at?: string | null;
          last_delivered_message_id?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          conversation_id?: string;
          user_id?: string;
          last_read_at?: string | null;
          last_read_message_id?: string | null;
          last_delivered_at?: string | null;
          last_delivered_message_id?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      messages: {
        Row: {
          id: string;
          conversation_id: string;
          sender_id: string;
          body: string;
          created_at: string;
          reply_to_message_id: string | null;
          message_type: 'text' | 'voice' | 'video' | 'image' | 'file';
          media_path: string | null;
          media_mime_type: string | null;
          media_duration_ms: number | null;
          media_size_bytes: number | null;
          media_waveform: number[] | null;
          file_name: string | null;
          file_size_bytes: number | null;
          downloaded_at: string | null;
          cloud_deleted_at: string | null;
          cloud_expires_at: string | null;
        };
        Insert: {
          id?: string;
          conversation_id: string;
          sender_id: string;
          body: string;
          created_at?: string;
          reply_to_message_id?: string | null;
          message_type?: 'text' | 'voice' | 'video' | 'image' | 'file';
          media_path?: string | null;
          media_mime_type?: string | null;
          media_duration_ms?: number | null;
          media_size_bytes?: number | null;
          media_waveform?: number[] | null;
          file_name?: string | null;
          file_size_bytes?: number | null;
          downloaded_at?: string | null;
          cloud_deleted_at?: string | null;
          cloud_expires_at?: string | null;
        };
        Update: {
          id?: string;
          conversation_id?: string;
          sender_id?: string;
          body?: string;
          created_at?: string;
          reply_to_message_id?: string | null;
          message_type?: 'text' | 'voice' | 'video' | 'image' | 'file';
          media_path?: string | null;
          media_mime_type?: string | null;
          media_duration_ms?: number | null;
          media_size_bytes?: number | null;
          media_waveform?: number[] | null;
          file_name?: string | null;
          file_size_bytes?: number | null;
          downloaded_at?: string | null;
          cloud_deleted_at?: string | null;
          cloud_expires_at?: string | null;
        };
        Relationships: [];
      };
      conversation_user_state: {
        Row: { conversation_id: string; user_id: string; hidden_before: string | null; muted_until: string | null; updated_at: string };
        Insert: { conversation_id: string; user_id: string; hidden_before?: string | null; muted_until?: string | null; updated_at?: string };
        Update: { conversation_id?: string; user_id?: string; hidden_before?: string | null; muted_until?: string | null; updated_at?: string };
        Relationships: [];
      };
      message_user_deletions: {
        Row: { message_id: string; user_id: string; deleted_at: string };
        Insert: { message_id: string; user_id: string; deleted_at?: string };
        Update: { message_id?: string; user_id?: string; deleted_at?: string };
        Relationships: [];
      };
      message_reactions: {
        Row: {
          id: string;
          message_id: string;
          user_id: string;
          emoji: string;
          created_at: string;
        };
        Insert: {
          id?: string;
          message_id: string;
          user_id: string;
          emoji: string;
          created_at?: string;
        };
        Update: {
          id?: string;
          message_id?: string;
          user_id?: string;
          emoji?: string;
          created_at?: string;
        };
        Relationships: [];
      };
      location_share_sessions: {
        Row: {
          id: string;
          user_low: string;
          user_high: string;
          requester_id: string;
          recipient_id: string;
          status: 'pending' | 'active' | 'ended' | 'expired' | 'declined' | 'canceled';
          requested_at: string;
          accepted_at: string | null;
          expires_at: string;
          ended_at: string | null;
          ended_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          user_low: string;
          user_high: string;
          requester_id: string;
          recipient_id: string;
          status?: 'pending' | 'active' | 'ended' | 'expired' | 'declined' | 'canceled';
          requested_at?: string;
          accepted_at?: string | null;
          expires_at: string;
          ended_at?: string | null;
          ended_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          user_low?: string;
          user_high?: string;
          requester_id?: string;
          recipient_id?: string;
          status?: 'pending' | 'active' | 'ended' | 'expired' | 'declined' | 'canceled';
          requested_at?: string;
          accepted_at?: string | null;
          expires_at?: string;
          ended_at?: string | null;
          ended_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      live_locations: {
        Row: {
          session_id: string;
          user_id: string;
          latitude: number;
          longitude: number;
          accuracy_m: number | null;
          heading: number | null;
          speed: number | null;
          captured_at: string;
          updated_at: string;
        };
        Insert: {
          session_id: string;
          user_id: string;
          latitude: number;
          longitude: number;
          accuracy_m?: number | null;
          heading?: number | null;
          speed?: number | null;
          captured_at: string;
          updated_at?: string;
        };
        Update: {
          session_id?: string;
          user_id?: string;
          latitude?: number;
          longitude?: number;
          accuracy_m?: number | null;
          heading?: number | null;
          speed?: number | null;
          captured_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      family_groups: {
        Row: {
          id: string;
          organizer_user_id: string;
          name: string;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          organizer_user_id: string;
          name?: string;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          organizer_user_id?: string;
          name?: string;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      family_invitations: {
        Row: {
          id: string;
          group_id: string;
          inviter_user_id: string;
          recipient_user_id: string;
          status: 'pending' | 'accepted' | 'declined' | 'canceled' | 'expired';
          created_at: string;
          updated_at: string;
          expires_at: string;
          responded_at: string | null;
        };
        Insert: {
          id?: string;
          group_id: string;
          inviter_user_id: string;
          recipient_user_id: string;
          status?: 'pending' | 'accepted' | 'declined' | 'canceled' | 'expired';
          created_at?: string;
          updated_at?: string;
          expires_at?: string;
          responded_at?: string | null;
        };
        Update: {
          id?: string;
          group_id?: string;
          inviter_user_id?: string;
          recipient_user_id?: string;
          status?: 'pending' | 'accepted' | 'declined' | 'canceled' | 'expired';
          created_at?: string;
          updated_at?: string;
          expires_at?: string;
          responded_at?: string | null;
        };
        Relationships: [];
      };
      family_memberships: {
        Row: {
          id: string;
          group_id: string;
          organizer_user_id: string;
          member_user_id: string;
          invitation_id: string | null;
          role: 'member';
          status: 'active' | 'revoked';
          joined_at: string;
          revoked_at: string | null;
          revoked_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          group_id: string;
          organizer_user_id: string;
          member_user_id: string;
          invitation_id?: string | null;
          role?: 'member';
          status?: 'active' | 'revoked';
          joined_at?: string;
          revoked_at?: string | null;
          revoked_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          group_id?: string;
          organizer_user_id?: string;
          member_user_id?: string;
          invitation_id?: string | null;
          role?: 'member';
          status?: 'active' | 'revoked';
          joined_at?: string;
          revoked_at?: string | null;
          revoked_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      family_consent_records: {
        Row: {
          id: string;
          invitation_id: string;
          membership_id: string;
          group_id: string;
          inviter_user_id: string;
          recipient_user_id: string;
          consent_version: string;
          consent_summary: string;
          accepted_at: string;
        };
        Insert: {
          id?: string;
          invitation_id: string;
          membership_id: string;
          group_id: string;
          inviter_user_id: string;
          recipient_user_id: string;
          consent_version: string;
          consent_summary: string;
          accepted_at?: string;
        };
        Update: {
          id?: string;
          invitation_id?: string;
          membership_id?: string;
          group_id?: string;
          inviter_user_id?: string;
          recipient_user_id?: string;
          consent_version?: string;
          consent_summary?: string;
          accepted_at?: string;
        };
        Relationships: [];
      };
      family_location_authorizations: {
        Row: {
          id: string;
          membership_id: string;
          group_id: string;
          viewer_user_id: string;
          subject_user_id: string;
          status: 'active' | 'revoked';
          granted_at: string;
          revoked_at: string | null;
          revoked_by: string | null;
          is_paused: boolean;
          paused_at: string | null;
          resumed_at: string | null;
          paused_by: string | null;
        };
        Insert: {
          id?: string;
          membership_id: string;
          group_id: string;
          viewer_user_id: string;
          subject_user_id: string;
          status?: 'active' | 'revoked';
          granted_at?: string;
          revoked_at?: string | null;
          revoked_by?: string | null;
          is_paused?: boolean;
          paused_at?: string | null;
          resumed_at?: string | null;
          paused_by?: string | null;
        };
        Update: {
          id?: string;
          membership_id?: string;
          group_id?: string;
          viewer_user_id?: string;
          subject_user_id?: string;
          status?: 'active' | 'revoked';
          granted_at?: string;
          revoked_at?: string | null;
          revoked_by?: string | null;
          is_paused?: boolean;
          paused_at?: string | null;
          resumed_at?: string | null;
          paused_by?: string | null;
        };
        Relationships: [];
      };
      family_live_locations: {
        Row: {
          user_id: string;
          latitude: number;
          longitude: number;
          accuracy_m: number | null;
          heading: number | null;
          speed: number | null;
          captured_at: string;
          updated_at: string;
        };
        Insert: {
          user_id: string;
          latitude: number;
          longitude: number;
          accuracy_m?: number | null;
          heading?: number | null;
          speed?: number | null;
          captured_at: string;
          updated_at?: string;
        };
        Update: {
          user_id?: string;
          latitude?: number;
          longitude?: number;
          accuracy_m?: number | null;
          heading?: number | null;
          speed?: number | null;
          captured_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
    };
    Views: Record<string, never>;
    Functions: {
      is_verified_profile_owner: {
        Args: Record<string, never>;
        Returns: boolean;
      };
      is_username_available: {
        Args: {
          candidate_username: string;
        };
        Returns: boolean;
      };
      lookup_profile_by_username: {
        Args: {
          candidate_username: string;
        };
        Returns: Array<{
          user_id: string;
          username: string;
          display_name: string | null;
          relationship_status: 'self' | 'friends' | 'outgoing_pending' | 'incoming_pending' | 'none';
          pending_request_id: string | null;
        }>;
      };
      send_friend_request: {
        Args: {
          target_user_id: string;
        };
        Returns: Array<{
          request_id: string;
          outcome: 'created' | 'already_pending' | 'crossed_incoming';
          status: 'pending' | 'accepted' | 'declined' | 'canceled';
          sender_id: string;
          recipient_id: string;
          created_at: string;
        }>;
      };
      respond_friend_request: {
        Args: {
          request_id: string;
          decision: 'accept' | 'decline' | 'cancel';
        };
        Returns: Array<{
          id: string;
          status: 'accepted' | 'declined' | 'canceled';
          friendship_id: string | null;
          responded_at: string;
        }>;
      };
      list_friend_requests: {
        Args: Record<string, never>;
        Returns: Array<{
          request_id: string;
          direction: 'incoming' | 'outgoing';
          peer_user_id: string;
          peer_username: string;
          peer_display_name: string | null;
          status: 'pending';
          created_at: string;
        }>;
      };
      list_friends: {
        Args: Record<string, never>;
        Returns: Array<{
          friendship_id: string;
          friend_user_id: string;
          username: string;
          display_name: string | null;
          created_at: string;
        }>;
      };
      remove_friend: {
        Args: {
          target_user_id: string;
        };
        Returns: boolean;
      };
      get_or_create_conversation: {
        Args: {
          target_user_id: string;
        };
        Returns: Array<{
          conversation_id: string;
          peer_user_id: string;
          peer_username: string;
          peer_display_name: string | null;
          is_friend: boolean;
          created_at: string;
          last_message_at: string | null;
        }>;
      };
      list_conversations: {
        Args: Record<string, never>;
        Returns: Array<{
          conversation_id: string;
          peer_user_id: string;
          peer_username: string;
          peer_display_name: string | null;
          is_friend: boolean;
          last_message_id: string | null;
          last_message_sender_id: string | null;
          last_message_body: string | null;
          last_message_created_at: string | null;
          last_read_at: string | null;
          unread_count: number;
          created_at: string;
        }>;
      };
      list_messages: {
        Args: {
          p_conversation_id: string;
          p_before_created_at?: string | null;
          p_before_id?: string | null;
          p_limit?: number;
        };
        Returns: Array<{
          id: string;
          conversation_id: string;
          sender_id: string;
          body: string;
          created_at: string;
        }>;
      };
      send_message: {
        Args: {
          p_conversation_id: string;
          p_body: string;
        };
        Returns: Array<{
          id: string;
          conversation_id: string;
          sender_id: string;
          body: string;
          created_at: string;
        }>;
      };
      list_conversations_v2: {
        Args: Record<string, never>;
        Returns: Array<{
          conversation_id: string; peer_user_id: string; peer_username: string;
          peer_display_name: string | null; is_friend: boolean; last_message_id: string | null;
          last_message_sender_id: string | null; last_message_body: string | null;
          last_message_created_at: string | null; last_read_at: string | null;
          unread_count: number; created_at: string; muted_until: string | null;
          last_message_type?: 'text' | 'voice' | 'video' | 'image' | 'file' | null;
        }>;
      };
      list_messages_v2: {
        Args: { p_conversation_id: string; p_before_created_at?: string | null; p_before_id?: string | null; p_limit?: number };
        Returns: Array<{
          id: string; conversation_id: string; sender_id: string; body: string; created_at: string;
          reply_to_message_id: string | null; reply_body: string | null; reply_sender_id: string | null;
          delivery_state: 'sent' | 'delivered' | 'read' | null;
          message_type?: 'text' | 'voice' | 'video' | 'image' | 'file' | null;
          media_path?: string | null;
          media_mime_type?: string | null;
          media_duration_ms?: number | null;
          media_size_bytes?: number | null;
          media_waveform?: number[] | null;
          file_name?: string | null;
          file_size_bytes?: number | null;
          downloaded_at?: string | null;
          cloud_deleted_at?: string | null;
          cloud_expires_at?: string | null;
          reactions?: unknown;
        }>;
      };
      send_message_v2: {
        Args: { p_conversation_id: string; p_body: string; p_reply_to_message_id?: string | null };
        Returns: Array<{
          id: string; conversation_id: string; sender_id: string; body: string; created_at: string;
          reply_to_message_id: string | null; reply_body: string | null; reply_sender_id: string | null;
        }>;
      };
      send_voice_message: {
        Args: {
          p_conversation_id: string;
          p_media_path: string;
          p_media_mime_type: string;
          p_media_duration_ms: number;
          p_media_size_bytes: number;
          p_media_waveform?: number[] | null;
          p_reply_to_message_id?: string | null;
        };
        Returns: Array<{
          id: string; conversation_id: string; sender_id: string; body: string; created_at: string;
          reply_to_message_id: string | null; reply_body: string | null; reply_sender_id: string | null;
          message_type: 'voice';
          media_path: string;
          media_mime_type: string;
          media_duration_ms: number;
          media_size_bytes: number;
          media_waveform: number[] | null;
        }>;
      };
      send_video_message: {
        Args: {
          p_conversation_id: string;
          p_media_path: string;
          p_media_mime_type: string;
          p_media_duration_ms: number;
          p_media_size_bytes: number;
          p_reply_to_message_id?: string | null;
        };
        Returns: Array<{
          id: string; conversation_id: string; sender_id: string; body: string; created_at: string;
          reply_to_message_id: string | null; reply_body: string | null; reply_sender_id: string | null;
          message_type: 'video';
          media_path: string;
          media_mime_type: string;
          media_duration_ms: number;
          media_size_bytes: number;
          media_waveform: number[] | null;
        }>;
      };
      send_attachment_message: {
        Args: {
          p_conversation_id: string;
          p_message_type: 'image' | 'file';
          p_media_path: string;
          p_media_mime_type: string;
          p_file_name: string;
          p_file_size_bytes: number;
          p_media_duration_ms?: number | null;
          p_reply_to_message_id?: string | null;
        };
        Returns: Array<{
          id: string; conversation_id: string; sender_id: string; body: string; created_at: string;
          reply_to_message_id: string | null; reply_body: string | null; reply_sender_id: string | null;
          message_type: 'image' | 'file';
          media_path: string;
          media_mime_type: string;
          media_duration_ms: number | null;
          media_size_bytes: number;
          media_waveform: number[] | null;
          file_name: string;
          file_size_bytes: number;
          downloaded_at: string | null;
          cloud_deleted_at: string | null;
          cloud_expires_at: string | null;
        }>;
      };
      create_attachment_download_receipt: {
        Args: {
          p_message_id: string;
        };
        Returns: Array<{
          receipt_token: string;
          message_id: string;
          expires_at: string;
        }>;
      };
      confirm_attachment_download: {
        Args: {
          p_message_id: string;
          p_receipt_token: string;
        };
        Returns: Array<{
          message_id: string;
          downloaded_at: string | null;
          cloud_expires_at: string | null;
          cloud_deleted_at: string | null;
        }>;
      };
      chat_delete_message: { Args: { p_message_id: string; p_for_both: boolean }; Returns: boolean };
      chat_delete_conversation: { Args: { p_conversation_id: string; p_for_both: boolean }; Returns: boolean };
      chat_set_mute: { Args: { p_conversation_id: string; p_muted_until: string | null }; Returns: string | null };
      toggle_message_reaction: {
        Args: { p_message_id: string; p_emoji: string };
        Returns: Array<{
          message_id: string;
          conversation_id: string;
          action: 'added' | 'removed';
          reactions: unknown;
        }>;
      };
      get_message_reactions: {
        Args: { p_message_id: string };
        Returns: unknown;
      };
      touch_my_presence: { Args: Record<string, never>; Returns: string };
      mark_conversation_delivered: { Args: { p_conversation_id: string; p_message_id: string }; Returns: string };
      mark_conversation_read: {
        Args: {
          p_conversation_id: string;
        };
        Returns: string;
      };
      request_location_share: {
        Args: {
          target_user_id: string;
        };
        Returns: Array<{
          session_id: string;
          outcome: 'created' | 'already_pending' | 'already_active' | 'crossed_incoming';
          status: 'pending' | 'active';
          requester_id: string;
          recipient_id: string;
          requested_at: string;
          accepted_at: string | null;
          expires_at: string;
        }>;
      };
      accept_location_share: {
        Args: {
          session_id: string;
        };
        Returns: Array<{
          id: string;
          status: 'active';
          requester_id: string;
          recipient_id: string;
          accepted_at: string;
          expires_at: string;
        }>;
      };
      decline_location_share: {
        Args: {
          session_id: string;
        };
        Returns: Array<{
          id: string;
          status: 'declined';
          ended_at: string;
          ended_by: string | null;
        }>;
      };
      end_location_share: {
        Args: {
          session_id: string;
        };
        Returns: Array<{
          id: string;
          status: 'ended' | 'canceled' | 'declined';
          ended_at: string;
          ended_by: string | null;
        }>;
      };
      extend_location_share: {
        Args: {
          session_id: string;
        };
        Returns: Array<{
          id: string;
          status: 'active';
          accepted_at: string;
          expires_at: string;
        }>;
      };
      publish_live_location: {
        Args: {
          session_id: string;
          latitude: number;
          longitude: number;
          accuracy_m?: number | null;
          heading?: number | null;
          speed?: number | null;
          captured_at: string;
        };
        Returns: string;
      };
      get_location_share_sessions: {
        Args: Record<string, never>;
        Returns: Array<{
          session_id: string;
          peer_user_id: string;
          peer_username: string;
          peer_display_name: string | null;
          is_friend: boolean;
          requester_id: string;
          recipient_id: string;
          status: 'pending' | 'active' | 'ended' | 'expired' | 'declined' | 'canceled';
          requested_at: string;
          accepted_at: string | null;
          expires_at: string;
          ended_at: string | null;
          ended_by: string | null;
          can_accept: boolean;
          can_decline: boolean;
          is_active: boolean;
        }>;
      };
      set_location_share_paused: { Args: { session_id: string; paused: boolean }; Returns: boolean };
      get_location_share_pause_states: { Args: { session_id: string }; Returns: Array<{ user_id: string; is_paused: boolean; updated_at: string }> };
      get_live_locations: {
        Args: {
          session_id: string;
        };
        Returns: Array<{
          user_id: string;
          latitude: number;
          longitude: number;
          accuracy_m: number | null;
          heading: number | null;
          speed: number | null;
          captured_at: string;
          updated_at: string;
        }>;
      };
      cleanup_expired_location_shares: {
        Args: Record<string, never>;
        Returns: number;
      };
      create_or_get_my_family_group: {
        Args: { p_name?: string };
        Returns: Array<{
          group_id: string;
          organizer_user_id: string;
          name: string;
          created_at: string;
          updated_at: string;
        }>;
      };
      get_my_family_group: {
        Args: Record<string, never>;
        Returns: Array<{
          group_id: string;
          organizer_user_id: string;
          name: string;
          created_at: string;
          updated_at: string;
        }>;
      };
      lookup_family_invite_candidate: {
        Args: { candidate_username: string };
        Returns: Array<{
          user_id: string;
          username: string;
          display_name: string | null;
          invite_status: 'self' | 'already_member' | 'pending_invited' | 'eligible';
          pending_invitation_id: string | null;
        }>;
      };
      invite_family_member: {
        Args: { target_user_id: string };
        Returns: Array<{
          invitation_id: string;
          group_id: string;
          outcome: 'created' | 'already_pending';
          status: 'pending' | 'accepted' | 'declined' | 'canceled' | 'expired';
          inviter_user_id: string;
          recipient_user_id: string;
          created_at: string;
          expires_at: string;
        }>;
      };
      respond_family_invitation: {
        Args: {
          p_invitation_id: string;
          p_decision: 'accept' | 'decline' | 'cancel';
          p_consent_version?: string | null;
          p_consent_summary?: string | null;
        };
        Returns: Array<{
          invitation_id: string;
          status: 'accepted' | 'declined' | 'canceled';
          membership_id: string | null;
          responded_at: string;
        }>;
      };
      list_family_invitations: {
        Args: Record<string, never>;
        Returns: Array<{
          invitation_id: string;
          group_id: string;
          group_name: string;
          direction: 'incoming' | 'outgoing';
          inviter_user_id: string;
          inviter_username: string;
          inviter_display_name: string | null;
          recipient_user_id: string;
          recipient_username: string;
          recipient_display_name: string | null;
          status: 'pending';
          created_at: string;
          expires_at: string;
        }>;
      };
      list_family_memberships: {
        Args: Record<string, never>;
        Returns: Array<{
          membership_id: string;
          group_id: string;
          group_name: string;
          my_role: 'organizer' | 'member';
          peer_user_id: string;
          peer_username: string;
          peer_display_name: string | null;
          can_view_peer_location: boolean;
          is_sharing_with_peer: boolean;
          joined_at: string;
          consent_version: string | null;
          consent_accepted_at: string | null;
          is_location_paused: boolean;
          location_paused_at: string | null;
          location_resumed_at: string | null;
        }>;
      };
      set_family_member_location_paused: {
        Args: {
          p_membership_id: string;
          p_paused: boolean;
        };
        Returns: Array<{
          membership_id: string;
          is_location_paused: boolean;
          location_paused_at: string | null;
          location_resumed_at: string | null;
        }>;
      };
      remove_family_member: {
        Args: { p_membership_id: string };
        Returns: boolean;
      };
      publish_family_live_location: {
        Args: {
          latitude: number;
          longitude: number;
          accuracy_m?: number | null;
          heading?: number | null;
          speed?: number | null;
          captured_at: string;
        };
        Returns: string;
      };
      get_family_member_location: {
        Args: { p_subject_user_id: string };
        Returns: Array<{
          subject_user_id: string;
          subject_username: string;
          subject_display_name: string | null;
          latitude: number | null;
          longitude: number | null;
          accuracy_m: number | null;
          heading: number | null;
          speed: number | null;
          captured_at: string | null;
          updated_at: string | null;
          peer_last_seen_at: string | null;
          server_now: string;
          is_location_paused: boolean;
          location_paused_at: string | null;
          location_resumed_at: string | null;
        }>;
      };
      create_group_ride: {
        Args: {
          p_name: string;
          p_transport_category: 'motorcycle' | 'car' | 'bicycle' | 'walking';
          p_destination?: string | null;
          p_description?: string | null;
        };
        Returns: Array<{
          ride_id: string;
          name: string;
          destination: string | null;
          description: string | null;
          transport_category: 'motorcycle' | 'car' | 'bicycle' | 'walking';
          status: 'lobby' | 'active' | 'completed' | 'cancelled';
          joining_policy: 'invitation-only';
          max_participants: number;
          owner_user_id: string;
          leader_user_id: string;
          sweep_user_id: string | null;
          created_at: string;
          started_at: string | null;
          ended_at: string | null;
          updated_at: string;
          participants: unknown;
          events: unknown;
        }>;
      };
      create_group_ride_invitation: {
        Args: {
          p_ride_id: string;
          p_expires_in_hours?: number;
          p_max_uses?: number;
          p_label?: string | null;
        };
        Returns: Array<{
          invitation_id: string;
          ride_id: string;
          invite_token: string;
          invite_code: string;
          code_hint: string;
          label: string | null;
          max_uses: number;
          use_count: number;
          status: 'active' | 'revoked' | 'exhausted' | 'expired';
          expires_at: string;
          created_at: string;
        }>;
      };
      redeem_group_ride_invitation: {
        Args: { p_token: string };
        Returns: Array<{
          ride_id: string;
          name: string;
          destination: string | null;
          description: string | null;
          transport_category: 'motorcycle' | 'car' | 'bicycle' | 'walking';
          status: 'lobby' | 'active' | 'completed' | 'cancelled';
          joining_policy: 'invitation-only';
          max_participants: number;
          owner_user_id: string;
          leader_user_id: string;
          sweep_user_id: string | null;
          created_at: string;
          started_at: string | null;
          ended_at: string | null;
          updated_at: string;
          participants: unknown;
          events: unknown;
          joined_event_id: string;
        }>;
      };
      revoke_group_ride_invitation: {
        Args: { p_invitation_id: string };
        Returns: boolean;
      };
      start_group_ride: {
        Args: { p_ride_id: string };
        Returns: Array<{
          ride_id: string;
          status: 'active';
          started_at: string;
          updated_at: string;
          event_id: string;
        }>;
      };
      end_group_ride: {
        Args: { p_ride_id: string };
        Returns: Array<{
          ride_id: string;
          status: 'completed' | 'cancelled';
          ended_at: string;
          updated_at: string;
          event_id: string;
        }>;
      };
      leave_group_ride: {
        Args: { p_ride_id: string };
        Returns: Array<{
          ride_id: string;
          ride_status: 'lobby' | 'active' | 'completed' | 'cancelled';
          left_at: string;
          event_id: string;
        }>;
      };
      update_group_ride_roles: {
        Args: {
          p_ride_id: string;
          p_sweep_user_id?: string | null;
          p_new_leader_user_id?: string | null;
          p_clear_sweep?: boolean;
        };
        Returns: Array<{
          ride_id: string;
          leader_user_id: string;
          sweep_user_id: string | null;
          updated_at: string;
          participants: unknown;
          events: unknown;
          latest_event_id: string | null;
        }>;
      };
      set_group_ride_readiness: {
        Args: {
          p_ride_id: string;
          p_readiness: 'waiting' | 'ready';
        };
        Returns: boolean;
      };
      list_my_group_rides: {
        Args: Record<string, never>;
        Returns: Array<{
          ride_id: string;
          name: string;
          destination: string | null;
          description: string | null;
          transport_category: 'motorcycle' | 'car' | 'bicycle' | 'walking';
          status: 'lobby' | 'active' | 'completed' | 'cancelled';
          joining_policy: 'invitation-only';
          max_participants: number;
          owner_user_id: string;
          leader_user_id: string;
          sweep_user_id: string | null;
          created_at: string;
          started_at: string | null;
          ended_at: string | null;
          updated_at: string;
          participants: unknown;
          events: unknown;
        }>;
      };
      get_group_ride_details: {
        Args: { p_ride_id: string };
        Returns: Array<{
          ride_id: string;
          name: string;
          destination: string | null;
          description: string | null;
          transport_category: 'motorcycle' | 'car' | 'bicycle' | 'walking';
          status: 'lobby' | 'active' | 'completed' | 'cancelled';
          joining_policy: 'invitation-only';
          max_participants: number;
          owner_user_id: string;
          leader_user_id: string;
          sweep_user_id: string | null;
          created_at: string;
          started_at: string | null;
          ended_at: string | null;
          updated_at: string;
          participants: unknown;
          events: unknown;
        }>;
      };
      list_group_ride_invitations: {
        Args: { p_ride_id: string };
        Returns: Array<{
          invitation_id: string;
          ride_id: string;
          code_hint: string;
          label: string | null;
          max_uses: number;
          use_count: number;
          status: 'active' | 'revoked' | 'exhausted' | 'expired';
          expires_at: string;
          revoked_at: string | null;
          created_at: string;
        }>;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
}
