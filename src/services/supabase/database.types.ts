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
          created_at: string;
          updated_at: string;
        };
        Insert: {
          conversation_id: string;
          user_id: string;
          last_read_at?: string | null;
          last_read_message_id?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          conversation_id?: string;
          user_id?: string;
          last_read_at?: string | null;
          last_read_message_id?: string | null;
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
        };
        Insert: {
          id?: string;
          conversation_id: string;
          sender_id: string;
          body: string;
          created_at?: string;
        };
        Update: {
          id?: string;
          conversation_id?: string;
          sender_id?: string;
          body?: string;
          created_at?: string;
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
      mark_conversation_read: {
        Args: {
          p_conversation_id: string;
        };
        Returns: string;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
}
