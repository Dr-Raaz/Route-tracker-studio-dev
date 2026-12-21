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
      group_rides: {
        Row: {
          id: string;
          name: string;
          destination: string | null;
          description: string | null;
          transport_category: 'motorcycle' | 'car' | 'bicycle' | 'walking';
          owner_user_id: string;
          leader_user_id: string;
          sweep_user_id: string | null;
          max_participants: number;
          joining_policy: 'restricted';
          status: 'lobby' | 'active' | 'completed' | 'cancelled';
          group_username: string | null;
          group_password_hash: string | null;
          password_updated_at: string | null;
          allow_credential_joining: boolean;
          allow_friend_invitations: boolean;
          created_at: string;
          started_at: string | null;
          ended_at: string | null;
          updated_at: string;
        };
        Insert: {
          id?: string;
          name: string;
          destination?: string | null;
          description?: string | null;
          transport_category: 'motorcycle' | 'car' | 'bicycle' | 'walking';
          owner_user_id: string;
          leader_user_id: string;
          sweep_user_id?: string | null;
          max_participants?: number;
          joining_policy?: 'restricted';
          status?: 'lobby' | 'active' | 'completed' | 'cancelled';
          group_username?: string | null;
          group_password_hash?: string | null;
          password_updated_at?: string | null;
          allow_credential_joining?: boolean;
          allow_friend_invitations?: boolean;
          created_at?: string;
          started_at?: string | null;
          ended_at?: string | null;
          updated_at?: string;
        };
        Update: {
          id?: string;
          name?: string;
          destination?: string | null;
          description?: string | null;
          transport_category?: 'motorcycle' | 'car' | 'bicycle' | 'walking';
          owner_user_id?: string;
          leader_user_id?: string;
          sweep_user_id?: string | null;
          max_participants?: number;
          joining_policy?: 'restricted';
          status?: 'lobby' | 'active' | 'completed' | 'cancelled';
          group_username?: string | null;
          group_password_hash?: string | null;
          password_updated_at?: string | null;
          allow_credential_joining?: boolean;
          allow_friend_invitations?: boolean;
          created_at?: string;
          started_at?: string | null;
          ended_at?: string | null;
          updated_at?: string;
        };
        Relationships: [];
      };
      group_ride_participants: {
        Row: {
          id: string;
          ride_id: string;
          user_id: string;
          role: 'leader' | 'sweep' | 'rider';
          transport_category: 'motorcycle' | 'car' | 'bicycle' | 'walking';
          status: 'active' | 'left' | 'removed';
          readiness: 'waiting' | 'ready';
          joined_at: string;
          left_at: string | null;
          last_active_at: string;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          ride_id: string;
          user_id: string;
          role?: 'leader' | 'sweep' | 'rider';
          transport_category: 'motorcycle' | 'car' | 'bicycle' | 'walking';
          status?: 'active' | 'left' | 'removed';
          readiness?: 'waiting' | 'ready';
          joined_at?: string;
          left_at?: string | null;
          last_active_at?: string;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          ride_id?: string;
          user_id?: string;
          role?: 'leader' | 'sweep' | 'rider';
          transport_category?: 'motorcycle' | 'car' | 'bicycle' | 'walking';
          status?: 'active' | 'left' | 'removed';
          readiness?: 'waiting' | 'ready';
          joined_at?: string;
          left_at?: string | null;
          last_active_at?: string;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      group_ride_events: {
        Row: {
          id: string;
          ride_id: string;
          actor_user_id: string;
          target_user_id: string | null;
          event_type: string;
          metadata: unknown;
          created_at: string;
        };
        Insert: {
          id?: string;
          ride_id: string;
          actor_user_id: string;
          target_user_id?: string | null;
          event_type: string;
          metadata?: unknown;
          created_at?: string;
        };
        Update: {
          id?: string;
          ride_id?: string;
          actor_user_id?: string;
          target_user_id?: string | null;
          event_type?: string;
          metadata?: unknown;
          created_at?: string;
        };
        Relationships: [];
      };
      group_ride_alerts: {
        Row: {
          id: string;
          ride_id: string;
          sender_user_id: string;
          alert_kind: 'fuel' | 'break' | 'help' | 'sos';
          status: 'active' | 'resolved' | 'cancelled';
          client_request_id: string | null;
          latitude: number | null;
          longitude: number | null;
          accuracy_m: number | null;
          location_captured_at: string | null;
          resolved_by_user_id: string | null;
          resolved_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          ride_id: string;
          sender_user_id: string;
          alert_kind: 'fuel' | 'break' | 'help' | 'sos';
          status?: 'active' | 'resolved' | 'cancelled';
          client_request_id?: string | null;
          latitude?: number | null;
          longitude?: number | null;
          accuracy_m?: number | null;
          location_captured_at?: string | null;
          resolved_by_user_id?: string | null;
          resolved_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          ride_id?: string;
          sender_user_id?: string;
          alert_kind?: 'fuel' | 'break' | 'help' | 'sos';
          status?: 'active' | 'resolved' | 'cancelled';
          client_request_id?: string | null;
          latitude?: number | null;
          longitude?: number | null;
          accuracy_m?: number | null;
          location_captured_at?: string | null;
          resolved_by_user_id?: string | null;
          resolved_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      group_ride_alert_acknowledgements: {
        Row: {
          alert_id: string;
          ride_id: string;
          user_id: string;
          acknowledged_at: string;
        };
        Insert: {
          alert_id: string;
          ride_id: string;
          user_id: string;
          acknowledged_at?: string;
        };
        Update: {
          alert_id?: string;
          ride_id?: string;
          user_id?: string;
          acknowledged_at?: string;
        };
        Relationships: [];
      };
      group_ride_join_requests: {
        Row: {
          id: string;
          ride_id: string;
          requester_user_id: string;
          join_method: 'credentials';
          status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'invalidated';
          credential_version: string | null;
          reviewed_by: string | null;
          reviewed_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          ride_id: string;
          requester_user_id: string;
          join_method: 'credentials';
          status?: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'invalidated';
          credential_version?: string | null;
          reviewed_by?: string | null;
          reviewed_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          ride_id?: string;
          requester_user_id?: string;
          join_method?: 'credentials';
          status?: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'invalidated';
          credential_version?: string | null;
          reviewed_by?: string | null;
          reviewed_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      group_ride_friend_invitations: {
        Row: {
          id: string;
          ride_id: string;
          inviter_user_id: string;
          invited_user_id: string;
          status: 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired';
          responded_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          ride_id: string;
          inviter_user_id: string;
          invited_user_id: string;
          status?: 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired';
          responded_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          ride_id?: string;
          inviter_user_id?: string;
          invited_user_id?: string;
          status?: 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired';
          responded_at?: string | null;
          created_at?: string;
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
          p_group_username?: string | null;
          p_group_password?: string | null;
          p_allow_credential_joining?: boolean | null;
          p_allow_friend_invitations?: boolean;
        };
        Returns: Array<{
          ride_id: string;
          name: string;
          destination: string | null;
          description: string | null;
          transport_category: 'motorcycle' | 'car' | 'bicycle' | 'walking';
          status: 'lobby' | 'active' | 'completed' | 'cancelled';
          joining_policy: 'restricted';
          max_participants: number;
          owner_user_id: string;
          leader_user_id: string;
          sweep_user_id: string | null;
          group_username: string | null;
          has_password: boolean;
          allow_credential_joining: boolean;
          allow_friend_invitations: boolean;
          pending_join_request_count: number;
          pending_friend_invite_count: number;
          created_at: string;
          started_at: string | null;
          ended_at: string | null;
          updated_at: string;
          participants: unknown;
          events: unknown;
        }>;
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
          joining_policy: 'restricted';
          max_participants: number;
          owner_user_id: string;
          leader_user_id: string;
          sweep_user_id: string | null;
          group_username: string | null;
          has_password: boolean;
          allow_credential_joining: boolean;
          allow_friend_invitations: boolean;
          pending_join_request_count: number;
          pending_friend_invite_count: number;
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
          joining_policy: 'restricted';
          max_participants: number;
          owner_user_id: string;
          leader_user_id: string;
          sweep_user_id: string | null;
          group_username: string | null;
          has_password: boolean;
          allow_credential_joining: boolean;
          allow_friend_invitations: boolean;
          pending_join_request_count: number;
          pending_friend_invite_count: number;
          created_at: string;
          started_at: string | null;
          ended_at: string | null;
          updated_at: string;
          participants: unknown;
          events: unknown;
        }>;
      };
      check_group_username_availability: {
        Args: { p_group_username: string };
        Returns: boolean;
      };
      update_group_ride_joining_settings: {
        Args: {
          p_ride_id: string;
          p_allow_credential_joining: boolean;
          p_allow_friend_invitations: boolean;
        };
        Returns: Array<{
          ride_id: string;
          allow_credential_joining: boolean;
          allow_friend_invitations: boolean;
          updated_at: string;
          event_id: string;
        }>;
      };
      update_group_ride_credentials: {
        Args: {
          p_ride_id: string;
          p_group_password: string;
          p_group_username?: string | null;
        };
        Returns: Array<{
          ride_id: string;
          group_username: string;
          has_password: boolean;
          password_updated_at: string;
          invalidated_request_count: number;
          event_id: string;
        }>;
      };
      remove_group_ride_participant: {
        Args: {
          p_ride_id: string;
          p_target_user_id: string;
        };
        Returns: Array<{
          ride_id: string;
          removed_user_id: string;
          event_id: string;
        }>;
      };
      preview_group_ride_by_credentials: {
        Args: {
          p_group_username: string;
          p_group_password: string;
        };
        Returns: Array<{
          ride_id: string;
          name: string;
          destination: string | null;
          transport_category: 'motorcycle' | 'car' | 'bicycle' | 'walking';
          status: 'lobby' | 'active' | 'completed' | 'cancelled';
          group_username: string | null;
          leader_display_name: string;
          leader_username: string;
          participant_count: number;
          max_participants: number;
          caller_membership_status: 'active' | 'left' | 'removed' | null;
          existing_request_status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'invalidated' | null;
          allow_credential_joining: boolean;
        }>;
      };
      request_join_group_ride: {
        Args: {
          p_ride_id: string;
          p_join_method: 'credentials';
          p_secret: string;
        };
        Returns: Array<{
          request_id: string;
          ride_id: string;
          status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'invalidated';
          join_method: 'credentials';
          outcome: 'created' | 'already_pending';
          event_id: string | null;
          created_at: string;
        }>;
      };
      respond_group_ride_join_request: {
        Args: {
          p_request_id: string;
          p_decision: 'approve' | 'reject' | 'cancel';
        };
        Returns: Array<{
          request_id: string;
          ride_id: string;
          status: 'approved' | 'rejected' | 'cancelled';
          reviewed_at: string;
          event_id: string;
        }>;
      };
      list_group_ride_join_requests: {
        Args: { p_ride_id: string };
        Returns: Array<{
          request_id: string;
          ride_id: string;
          requester_user_id: string;
          requester_username: string;
          requester_display_name: string;
          join_method: 'credentials';
          status: 'pending';
          created_at: string;
          reviewed_at: string | null;
        }>;
      };
      list_my_group_ride_requests: {
        Args: Record<string, never>;
        Returns: Array<{
          request_id: string;
          ride_id: string;
          ride_name: string;
          group_username: string | null;
          destination: string | null;
          transport_category: 'motorcycle' | 'car' | 'bicycle' | 'walking';
          ride_status: 'lobby' | 'active' | 'completed' | 'cancelled';
          join_method: 'credentials';
          status: 'pending' | 'rejected' | 'invalidated';
          created_at: string;
          reviewed_at: string | null;
        }>;
      };
      invite_friends_to_group_ride: {
        Args: {
          p_ride_id: string;
          p_friend_user_ids: string[];
        };
        Returns: Array<{
          invitation_id: string;
          ride_id: string;
          invited_user_id: string;
          status: 'pending';
          outcome: 'created' | 'already_pending';
          event_id: string | null;
        }>;
      };
      respond_group_ride_friend_invitation: {
        Args: {
          p_invitation_id: string;
          p_decision: 'accept' | 'decline' | 'cancel';
        };
        Returns: Array<{
          invitation_id: string;
          ride_id: string;
          status: 'accepted' | 'declined' | 'cancelled';
          responded_at: string;
          event_id: string;
        }>;
      };
      list_group_ride_friend_invitations: {
        Args: { p_ride_id: string };
        Returns: Array<{
          invitation_id: string;
          ride_id: string;
          invited_user_id: string;
          invited_username: string;
          invited_display_name: string;
          status: 'pending';
          created_at: string;
          responded_at: string | null;
        }>;
      };
      list_my_group_ride_invitations: {
        Args: Record<string, never>;
        Returns: Array<{
          invitation_id: string;
          ride_id: string;
          ride_name: string;
          group_username: string | null;
          destination: string | null;
          transport_category: 'motorcycle' | 'car' | 'bicycle' | 'walking';
          ride_status: 'lobby' | 'active' | 'completed' | 'cancelled';
          inviter_user_id: string;
          inviter_username: string;
          inviter_display_name: string;
          participant_count: number;
          max_participants: number;
          status: 'pending';
          created_at: string;
        }>;
      };
      publish_group_ride_location: {
        Args: {
          p_ride_id: string;
          p_latitude: number;
          p_longitude: number;
          p_accuracy_m?: number | null;
          p_heading?: number | null;
          p_speed?: number | null;
          p_captured_at: string;
        };
        Returns: string;
      };
      get_group_ride_locations: {
        Args: { p_ride_id: string };
        Returns: Array<{
          user_id: string;
          latitude: number;
          longitude: number;
          accuracy_m: number | null;
          heading: number | null;
          speed: number | null;
          captured_at: string;
          updated_at: string;
          server_now: string;
        }>;
      };
      send_group_ride_alert: {
        Args: {
          p_ride_id: string;
          p_alert_kind: 'fuel' | 'break' | 'help' | 'sos';
          p_client_request_id?: string | null;
          p_latitude?: number | null;
          p_longitude?: number | null;
          p_accuracy_m?: number | null;
          p_location_captured_at?: string | null;
        };
        Returns: unknown;
      };
      list_group_ride_alerts: {
        Args: {
          p_ride_id: string;
          p_limit?: number;
        };
        Returns: unknown;
      };
      acknowledge_group_ride_alert: {
        Args: {
          p_alert_id: string;
        };
        Returns: unknown;
      };
      resolve_group_ride_sos: {
        Args: {
          p_alert_id: string;
        };
        Returns: unknown;
      };
      send_group_ride_signal: {
        Args: {
          p_ride_id: string;
          p_signal_type: 'fuel_requested' | 'break_requested' | 'help_requested' | 'sos_requested';
          p_note?: string | null;
        };
        Returns: string;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
}
